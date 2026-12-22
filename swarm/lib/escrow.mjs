/**
 * escrow.mjs — off-chain glue for the KILN receipt-gated escrow
 * (solana/programs/kiln-escrow). Dependency-free.
 *
 * Flow for one agent job:
 *   payer opens + funds the job  -> worker accepts -> worker delivers the
 *   file with KILN agent transfer -> the receiver re-verifies the received
 *   bytes against the signed manifest -> only then does the receipt signer
 *   sign `kiln-escrow/1:receipt || job || manifest_id` -> submit_receipt
 *   (with an Ed25519 precompile instruction) -> release pays the worker.
 *   After the deadline without a receipt: refund_after_deadline.
 *
 * Local validator only. Mainnet is refused.
 */
import { createHash } from "node:crypto";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { b58decode, signBytes } from "./transfer-identity.mjs";
import { writeFileAtomicSync } from "./state.mjs";
import { manifestId as transferManifestId, canonicalJson } from "./transfer-manifest.mjs";
import {
  SYSTEM_PROGRAM, TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, INSTRUCTIONS_SYSVAR,
  findProgramAddress, associatedTokenAddress, compileMessage, signMessage,
  ed25519VerifyIx, assertLocalRpc, rpc, latestBlockhash, sendAndConfirm,
  getAccountData, tokenBalance,
} from "./escrow-tx.mjs";

export const PROGRAM_ID = "B7SA2rcTVzLBkvxkpEDurjoikVgz59gaff5wKsR1Bzj6";
export const RECEIPT_PREFIX = Buffer.from("kiln-escrow/1:receipt");
export const STATUS = ["open", "accepted", "delivered", "released", "refunded", "cancelled"];

const DISC = {
  initialize: [175, 175, 109, 31, 13, 152, 155, 237],
  set_paused: [91, 60, 125, 192, 176, 225, 166, 218],
  open_job: [163, 204, 98, 140, 176, 150, 55, 123],
  bind_manifest: [202, 52, 7, 240, 184, 232, 197, 162],
  accept_job: [43, 201, 124, 1, 19, 189, 96, 10],
  cancel_before_accept: [47, 176, 81, 105, 209, 224, 143, 124],
  submit_receipt: [172, 84, 119, 35, 195, 154, 214, 176],
  release: [253, 249, 15, 206, 28, 127, 193, 241],
  refund_after_deadline: [175, 189, 26, 90, 209, 113, 41, 159],
};

const k = (pubkey, signer = false, writable = false) => ({ pubkey, signer, writable });

function u64le(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function i64le(n) { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; }
function manifestBytes(hex) {
  if (hex == null) return Buffer.alloc(32);
  const s = String(hex);
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error("manifest id must be 64 hex chars");
  return Buffer.from(s, "hex");
}

export function configAddress(programId = PROGRAM_ID) {
  return findProgramAddress([Buffer.from("escrow-config")], programId).address;
}
export function jobAddress(payer, jobId, programId = PROGRAM_ID) {
  return findProgramAddress([Buffer.from("job"), b58decode(payer), u64le(jobId)], programId).address;
}

export function receiptMessage(job, manifestHex) {
  return Buffer.concat([RECEIPT_PREFIX, b58decode(job), manifestBytes(manifestHex)]);
}
export function signReceipt(receiptSigner, job, manifestHex) {
  return signBytes(receiptSigner, receiptMessage(job, manifestHex));
}

export function decodeJob(data) {
  if (!data || data.length < 8 + 194) throw new Error("job account too small");
  let o = 8;
  const pk = () => { const v = data.subarray(o, o + 32); o += 32; return v; };
  const { b58encode } = await_b58;
  const bump = data[o]; o += 1;
  const jobId = data.readBigUInt64LE(o); o += 8;
  const payer = b58encode(pk());
  const worker = b58encode(pk());
  const receiptSigner = b58encode(pk());
  const mint = b58encode(pk());
  const amount = data.readBigUInt64LE(o); o += 8;
  const deadline = data.readBigInt64LE(o); o += 8;
  const expected = data.subarray(o, o + 32).toString("hex"); o += 32;
  const manifest = data.subarray(o, o + 32).toString("hex"); o += 32;
  const status = data[o]; o += 1;
  const openedAt = data.readBigInt64LE(o);
  return {
    bump, jobId: jobId.toString(), payer, worker, receiptSigner, mint,
    amount: amount.toString(), deadline: Number(deadline),
    expectedManifest: expected, manifestId: manifest,
    status: STATUS[status] || `unknown(${status})`, openedAt: Number(openedAt),
  };
}
import { b58encode as _b58encode } from "./transfer-identity.mjs";
const await_b58 = { b58encode: _b58encode };

export class EscrowClient {
  constructor({ rpcUrl, programId = PROGRAM_ID }) {
    assertLocalRpc(rpcUrl);
    this.rpcUrl = rpcUrl;
    this.programId = programId;
  }

  async send(instructions, signers, feePayer) {
    const recentBlockhash = await latestBlockhash(this.rpcUrl);
    const compiled = compileMessage({ feePayer: feePayer || signers[0].publicKey, instructions, recentBlockhash });
    const signed = signMessage(compiled, signers);
    return sendAndConfirm(this.rpcUrl, signed.transaction);
  }

  async getJob(job) {
    const data = await getAccountData(this.rpcUrl, job);
    if (!data) return null;
    return { address: job, ...decodeJob(data) };
  }

  async vaultOf(job, mint) { return associatedTokenAddress(job, mint); }
  async balance(tokenAccount) { return tokenBalance(this.rpcUrl, tokenAccount); }

  async chainTime() {
    const slot = await rpc(this.rpcUrl, "getSlot", [{ commitment: "confirmed" }]);
    const t = await rpc(this.rpcUrl, "getBlockTime", [slot]).catch(() => null);
    return t ?? Math.floor(Date.now() / 1000);
  }

  async initialize(admin) {
    const config = configAddress(this.programId);
    if (await getAccountData(this.rpcUrl, config)) return { config, signature: null, existed: true };
    const ix = {
      programId: this.programId,
      keys: [k(admin.publicKey, true, true), k(config, false, true), k(SYSTEM_PROGRAM)],
      data: Buffer.from(DISC.initialize),
    };
    return { config, signature: await this.send([ix], [admin]), existed: false };
  }

  async setPaused(admin, paused) {
    const ix = {
      programId: this.programId,
      keys: [k(admin.publicKey, true), k(configAddress(this.programId), false, true)],
      data: Buffer.concat([Buffer.from(DISC.set_paused), Buffer.from([paused ? 1 : 0])]),
    };
    return this.send([ix], [admin]);
  }

  async openJob(payer, { jobId, worker, receiptSigner, mint, amount, deadline, expectedManifest = null, payerTokens }) {
    const job = jobAddress(payer.publicKey, jobId, this.programId);
    const vault = associatedTokenAddress(job, mint);
    const ix = {
      programId: this.programId,
      keys: [
        k(payer.publicKey, true, true), k(worker), k(receiptSigner), k(mint),
        k(configAddress(this.programId)), k(job, false, true),
        k(payerTokens || associatedTokenAddress(payer.publicKey, mint), false, true), k(vault, false, true),
        k(TOKEN_PROGRAM), k(ASSOCIATED_TOKEN_PROGRAM), k(SYSTEM_PROGRAM),
      ],
      data: Buffer.concat([
        Buffer.from(DISC.open_job), u64le(jobId), u64le(amount), i64le(deadline), manifestBytes(expectedManifest),
      ]),
    };
    const signature = await this.send([ix], [payer]);
    return { job, vault, signature };
  }

  async bindManifest(payer, job, manifestHex) {
    const ix = {
      programId: this.programId,
      keys: [k(payer.publicKey, true), k(job, false, true)],
      data: Buffer.concat([Buffer.from(DISC.bind_manifest), manifestBytes(manifestHex)]),
    };
    return this.send([ix], [payer]);
  }

  async acceptJob(worker, job) {
    const ix = {
      programId: this.programId,
      keys: [k(worker.publicKey, true), k(configAddress(this.programId)), k(job, false, true)],
      data: Buffer.from(DISC.accept_job),
    };
    return this.send([ix], [worker]);
  }

  async settleIx(name, job) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    return { j, keys: null };
  }

  async cancelBeforeAccept(payer, job, payerTokens) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    const ix = {
      programId: this.programId,
      keys: [
        k(job, false, true), k(j.payer, false, true), k(j.mint), k(associatedTokenAddress(job, j.mint), false, true),
        k(payerTokens || associatedTokenAddress(j.payer, j.mint), false, true), k(TOKEN_PROGRAM),
      ],
      data: Buffer.from(DISC.cancel_before_accept),
    };
    return this.send([ix], [payer]);
  }

  async refundAfterDeadline(feePayer, job) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    const ix = {
      programId: this.programId,
      keys: [
        k(job, false, true), k(j.payer, false, true), k(j.mint), k(associatedTokenAddress(job, j.mint), false, true),
        k(associatedTokenAddress(j.payer, j.mint), false, true), k(TOKEN_PROGRAM),
      ],
      data: Buffer.from(DISC.refund_after_deadline),
    };
    return this.send([ix], [feePayer]);
  }

  /** Submit a receipt signed by the job's receipt signer (precompile verifies it). */
  async submitReceipt(feePayer, job, manifestHex, receiptSignature) {
    const verify = ed25519VerifyIx({
      publicKey: (await this.getJob(job)).receiptSigner,
      signature: receiptSignature,
      message: receiptMessage(job, manifestHex),
    });
    const ix = {
      programId: this.programId,
      keys: [k(configAddress(this.programId)), k(job, false, true), k(INSTRUCTIONS_SYSVAR)],
      data: Buffer.concat([Buffer.from(DISC.submit_receipt), manifestBytes(manifestHex)]),
    };
    return this.send([verify, ix], [feePayer]);
  }

  async release(feePayer, job) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    const ix = {
      programId: this.programId,
      keys: [
        k(configAddress(this.programId)), k(job, false, true), k(j.payer, false, true), k(j.mint),
        k(associatedTokenAddress(job, j.mint), false, true),
        k(associatedTokenAddress(j.worker, j.mint), false, true), k(TOKEN_PROGRAM),
      ],
      data: Buffer.from(DISC.release),
    };
    return this.send([ix], [feePayer]);
  }
}

// ---- delivery verification (off-chain half of the receipt) ----

/**
 * Re-verify a received file against the signed transfer manifest that was
 * sent. The manifest lists a SHA-256 per chunk; the file is re-hashed chunk
 * by chunk from disk. Returns { ok, manifestId, reason }.
 */
export function verifyDelivery({ manifest, filePath }) {
  if (!manifest || !Array.isArray(manifest.chunks)) return { ok: false, reason: "no manifest" };
  const id = transferManifestId(manifest);
  if (!existsSync(filePath)) return { ok: false, manifestId: id, reason: "received file missing" };
  const buf = readFileSync(filePath);
  if (buf.length !== manifest.size) return { ok: false, manifestId: id, reason: `size ${buf.length} != manifest ${manifest.size}` };
  const cs = manifest.chunkSize;
  for (let i = 0; i < manifest.chunks.length; i++) {
    const h = createHash("sha256").update(buf.subarray(i * cs, Math.min(buf.length, (i + 1) * cs))).digest("hex");
    if (h !== manifest.chunks[i]) return { ok: false, manifestId: id, reason: `chunk ${i} hash mismatch (tampered or corrupt delivery)` };
  }
  return { ok: true, manifestId: id };
}

// Same canonical JSON as transfer-manifest.mjs (sorted keys).
function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort().map((key) => JSON.stringify(key) + ":" + canonical(v[key])).join(",") + "}";
  }
  return JSON.stringify(v);
}

/**
 * From a successful transfer to submit_receipt + release.
 * Verifies the delivery first; a tampered/mismatched file produces NO
 * signature and NO transaction, so the job cannot be released.
 */
export async function settleDelivery(client, { feePayer, job, manifest, filePath, receiptSigner, release = true }) {
  const v = verifyDelivery({ manifest, filePath });
  if (!v.ok) return { released: false, submitted: false, reason: v.reason, manifestId: v.manifestId };
  const j = await client.getJob(job);
  if (!j) throw new Error(`no such job ${job}`);
  if (j.expectedManifest !== "0".repeat(64) && j.expectedManifest !== v.manifestId) {
    return { released: false, submitted: false, reason: "delivered manifest differs from the job's expected manifest", manifestId: v.manifestId };
  }
  if (receiptSigner.publicKey !== j.receiptSigner) {
    return { released: false, submitted: false, reason: "receipt signer key does not match the job", manifestId: v.manifestId };
  }
  const sig = signReceipt(receiptSigner, job, v.manifestId);
  const submitSig = await client.submitReceipt(feePayer, job, v.manifestId, sig);
  let releaseSig = null;
  if (release) releaseSig = await client.release(feePayer, job);
  return { submitted: true, released: !!releaseSig, manifestId: v.manifestId, submitSig, releaseSig };
}

// ---- local job records (state dir) ----
function jobsDir(dir) { return join(dir, "escrow-jobs"); }
export function saveJobRecord(dir, rec) {
  mkdirSync(jobsDir(dir), { recursive: true, mode: 0o700 });
  writeFileAtomicSync(join(jobsDir(dir), rec.id + ".json"), JSON.stringify(rec, null, 2) + "\n", { mode: 0o600 });
  return rec;
}
export function loadJobRecord(dir, id) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) throw new Error("bad job record id");
  const p = join(jobsDir(dir), id + ".json");
  if (!existsSync(p)) throw new Error(`no escrow job record ${id}`);
  return JSON.parse(readFileSync(p, "utf8"));
}
