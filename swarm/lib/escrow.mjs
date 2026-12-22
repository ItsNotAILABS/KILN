/**
 * escrow.mjs — off-chain glue for the KILN receipt-gated escrow
 * (solana/programs/kiln-escrow). Dependency-free.
 *
 * Flow for one agent job:
 *   payer opens + funds the job  -> worker accepts -> worker delivers the
 *   file with KILN agent transfer -> the receiver re-verifies the received
 *   bytes against the signed manifest -> only then does the receipt signer
 *   sign `kiln-escrow/1:receipt || job || manifest_id` -> submit_receipt +
 *   release in ONE atomic transaction when challenge_window == 0 (or
 *   submit_receipt alone when challenge_window > 0, followed by permissionless
 *   release after the window).
 *   Dispute: payer may dispute while accepted or within challenge_window;
 *   job.arbiter resolves to worker or back to payer.
 *   After the deadline without a receipt: refund_after_deadline.
 *
 * Local validator by default; devnet only when explicitly opted in. Mainnet is
 * always refused.
 */
import { createHash } from "node:crypto";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { b58decode, b58encode, signBytes } from "./transfer-identity.mjs";
import { writeFileAtomicSync } from "./state.mjs";
import { manifestId as transferManifestId } from "./transfer-manifest.mjs";
import {
  SYSTEM_PROGRAM, TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM, INSTRUCTIONS_SYSVAR,
  findProgramAddress, associatedTokenAddress, compileMessage, compileV0Message,
  signMessage, ed25519VerifyIx, assertAllowedRpc, rpc, latestBlockhash,
  sendAndConfirm, getAccountData, tokenBalance,
} from "./escrow-tx.mjs";

export const PROGRAM_ID = "B7SA2rcTVzLBkvxkpEDurjoikVgz59gaff5wKsR1Bzj6";
export const RECEIPT_PREFIX = Buffer.from("kiln-escrow/1:receipt");
export const STATUS = ["open", "accepted", "delivered", "released", "refunded", "cancelled", "disputed"];

const DISC = {
  initialize: [175, 175, 109, 31, 13, 152, 155, 237],
  set_paused: [91, 60, 125, 192, 176, 225, 166, 218],
  set_default_arbiter: [94, 66, 80, 29, 69, 147, 203, 112],
  open_job: [163, 204, 98, 140, 176, 150, 55, 123],
  bind_manifest: [202, 52, 7, 240, 184, 232, 197, 162],
  accept_job: [43, 201, 124, 1, 19, 189, 96, 10],
  cancel_before_accept: [47, 176, 81, 105, 209, 224, 143, 124],
  submit_receipt: [172, 84, 119, 35, 195, 154, 214, 176],
  release: [253, 249, 15, 206, 28, 127, 193, 241],
  refund_after_deadline: [175, 189, 26, 90, 209, 113, 41, 159],
  dispute_job: [101, 104, 253, 231, 1, 139, 108, 100],
  resolve_dispute: [231, 6, 202, 6, 96, 103, 12, 230],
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
  if (!data || data.length < 8 + 242) throw new Error("job account too small");
  let o = 8;
  const pk = () => { const v = data.subarray(o, o + 32); o += 32; return b58encode(v); };
  const bump = data[o]; o += 1;
  const jobId = data.readBigUInt64LE(o); o += 8;
  const payer = pk();
  const worker = pk();
  const receiptSigner = pk();
  const arbiter = pk();
  const mint = pk();
  const amount = data.readBigUInt64LE(o); o += 8;
  const deadline = Number(data.readBigInt64LE(o)); o += 8;
  const challengeWindow = Number(data.readBigUInt64LE(o)); o += 8;
  const expectedManifest = data.subarray(o, o + 32).toString("hex"); o += 32;
  const manifestId = data.subarray(o, o + 32).toString("hex"); o += 32;
  const status = data[o]; o += 1;
  const openedAt = Number(data.readBigInt64LE(o)); o += 8;
  const deliveredAt = Number(data.readBigInt64LE(o)); o += 8;
  return {
    bump, jobId: jobId.toString(), payer, worker, receiptSigner, arbiter, mint,
    amount: amount.toString(), deadline, challengeWindow,
    expectedManifest, manifestId,
    status: STATUS[status] || `unknown(${status})`, openedAt, deliveredAt,
  };
}

export class EscrowClient {
  constructor({ rpcUrl = "http://127.0.0.1:8899", programId = PROGRAM_ID, version = 0, allowDevnet } = {}) {
    assertAllowedRpc(rpcUrl, allowDevnet !== undefined ? { allowDevnet } : undefined);
    this.rpcUrl = rpcUrl;
    this.programId = programId;
    this.version = version; // 0 (v0 versioned) or "legacy"
  }

  async send(instructions, signers, feePayer, { version = this.version, addressLookupTables = [] } = {}) {
    const recentBlockhash = await latestBlockhash(this.rpcUrl);
    const compiled = version === 0
      ? compileV0Message({ feePayer: feePayer || signers[0].publicKey, instructions, recentBlockhash, addressLookupTables })
      : compileMessage({ feePayer: feePayer || signers[0].publicKey, instructions, recentBlockhash });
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

  async setDefaultArbiter(admin, arbiter) {
    const ix = {
      programId: this.programId,
      keys: [k(admin.publicKey, true), k(configAddress(this.programId), false, true)],
      data: Buffer.concat([Buffer.from(DISC.set_default_arbiter), b58decode(arbiter)]),
    };
    return this.send([ix], [admin]);
  }

  async openJob(payer, { jobId, worker, receiptSigner, arbiter = SYSTEM_PROGRAM, mint, amount, deadline, challengeWindow = 0, expectedManifest = null, payerTokens }) {
    const job = jobAddress(payer.publicKey, jobId, this.programId);
    const vault = associatedTokenAddress(job, mint);
    const ix = {
      programId: this.programId,
      keys: [
        k(payer.publicKey, true, true), k(worker), k(receiptSigner), k(arbiter), k(mint),
        k(configAddress(this.programId)), k(job, false, true),
        k(payerTokens || associatedTokenAddress(payer.publicKey, mint), false, true), k(vault, false, true),
        k(TOKEN_PROGRAM), k(ASSOCIATED_TOKEN_PROGRAM), k(SYSTEM_PROGRAM),
      ],
      data: Buffer.concat([
        Buffer.from(DISC.open_job), u64le(jobId), u64le(amount), i64le(deadline), u64le(challengeWindow), manifestBytes(expectedManifest),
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

  async cancelBeforeAccept(payer, job, payerTokens) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    const vault = associatedTokenAddress(job, j.mint);
    const ix = {
      programId: this.programId,
      keys: [
        k(payer.publicKey, true, true), k(job, false, true), k(j.mint),
        k(vault, false, true), k(payerTokens || associatedTokenAddress(j.payer, j.mint), false, true),
        k(TOKEN_PROGRAM),
      ],
      data: Buffer.from(DISC.cancel_before_accept),
    };
    return this.send([ix], [payer]);
  }

  async refundAfterDeadline(feePayer, job) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    const vault = associatedTokenAddress(job, j.mint);
    const ix = {
      programId: this.programId,
      keys: [
        k(job, false, true), k(j.payer, false, true), k(j.mint),
        k(vault, false, true), k(associatedTokenAddress(j.payer, j.mint), false, true),
        k(TOKEN_PROGRAM),
      ],
      data: Buffer.from(DISC.refund_after_deadline),
    };
    return this.send([ix], [feePayer]);
  }

  _submitReceiptIxs(j, job, manifestHex, receiptSignature) {
    const verifyIx = ed25519VerifyIx({
      publicKey: j.receiptSigner,
      signature: receiptSignature,
      message: receiptMessage(job, manifestHex),
    });
    const submitIx = {
      programId: this.programId,
      keys: [k(configAddress(this.programId)), k(job, false, true), k(INSTRUCTIONS_SYSVAR)],
      data: Buffer.concat([Buffer.from(DISC.submit_receipt), manifestBytes(manifestHex)]),
    };
    return [verifyIx, submitIx];
  }

  _releaseIx(j, job) {
    const vault = associatedTokenAddress(job, j.mint);
    return {
      programId: this.programId,
      keys: [
        k(configAddress(this.programId)), k(job, false, true), k(j.payer, false, true), k(j.mint),
        k(vault, false, true), k(associatedTokenAddress(j.worker, j.mint), false, true),
        k(TOKEN_PROGRAM),
      ],
      data: Buffer.from(DISC.release),
    };
  }

  async submitReceipt(feePayer, job, manifestHex, receiptSignature) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    return this.send(this._submitReceiptIxs(j, job, manifestHex, receiptSignature), [feePayer]);
  }

  /** Atomic single-tx `[Ed25519Verify, submit_receipt, release]` (valid when challenge_window == 0). */
  async submitReceiptAndRelease(feePayer, job, manifestHex, receiptSignature) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    const ixs = [...this._submitReceiptIxs(j, job, manifestHex, receiptSignature), this._releaseIx(j, job)];
    return this.send(ixs, [feePayer]);
  }

  async release(feePayer, job) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    return this.send([this._releaseIx(j, job)], [feePayer]);
  }

  async disputeJob(payer, job) {
    const ix = {
      programId: this.programId,
      keys: [k(payer.publicKey, true), k(job, false, true)],
      data: Buffer.from(DISC.dispute_job),
    };
    return this.send([ix], [payer]);
  }

  async resolveDispute(arbiter, job, payWorker) {
    const j = await this.getJob(job);
    if (!j) throw new Error(`no such job ${job}`);
    const vault = associatedTokenAddress(job, j.mint);
    const ix = {
      programId: this.programId,
      keys: [
        k(arbiter.publicKey, true), k(job, false, true), k(j.payer, false, true), k(j.mint),
        k(vault, false, true),
        k(associatedTokenAddress(j.worker, j.mint), false, true),
        k(associatedTokenAddress(j.payer, j.mint), false, true),
        k(TOKEN_PROGRAM),
      ],
      data: Buffer.concat([Buffer.from(DISC.resolve_dispute), Buffer.from([payWorker ? 1 : 0])]),
    };
    return this.send([ix], [arbiter]);
  }
}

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

/**
 * From a successful transfer to receipt + release.
 * Verifies the delivery first; a tampered/mismatched file produces NO
 * signature and NO transaction, so the job cannot be released.
 * When `release` is true and `job.challengeWindow === 0`, bundles
 * `[Ed25519Verify, submit_receipt, release]` in a single atomic transaction.
 * When `job.challengeWindow > 0`, submits the receipt only so the challenge
 * window is honored; caller invokes `release` after the window.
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
  if (release && j.challengeWindow === 0) {
    const txSig = await client.submitReceiptAndRelease(feePayer, job, v.manifestId, sig);
    return { submitted: true, released: true, atomic: true, manifestId: v.manifestId, submitSig: txSig, releaseSig: txSig };
  }
  const submitSig = await client.submitReceipt(feePayer, job, v.manifestId, sig);
  return {
    submitted: true, released: false, atomic: false,
    challengeWindow: j.challengeWindow, manifestId: v.manifestId, submitSig, releaseSig: null,
  };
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
