/**
 * escrow-jobs.mjs — operator actions for receipt-gated escrow jobs, shared by
 * `swarm.mjs job escrow ...` and the daemon's /v1/jobs routes.
 *
 * Records live under <stateDir>/escrow-jobs/<id>.json and hold public data
 * only (addresses, manifest ids, signatures). Keypairs are read from files
 * the operator names; keys are never written to the record.
 * Local validator only (see escrow-tx.mjs assertLocalRpc).
 */
import { randomBytes } from "node:crypto";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { keypairFromSolanaJson } from "./transfer-identity.mjs";
import { loadIdentity } from "./transfer.mjs";
import { manifestId as transferManifestId } from "./transfer-manifest.mjs";
import {
  EscrowClient, settleDelivery, saveJobRecord, loadJobRecord,
} from "./escrow.mjs";
import { associatedTokenAddress } from "./escrow-tx.mjs";

export class JobError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function kp(dir, file) {
  return file ? keypairFromSolanaJson(readFileSync(String(file), "utf8")) : loadIdentity(dir);
}
function client(body) {
  const url = body.rpc || process.env.KILN_ESCROW_RPC_URL || "http://127.0.0.1:8899";
  try { return new EscrowClient({ rpcUrl: url, ...(body.programId ? { programId: body.programId } : {}) }); }
  catch (e) { throw new JobError(400, e.message); }
}
function need(body, k) {
  if (body[k] === undefined || body[k] === null || body[k] === "") throw new JobError(400, `missing ${k}`);
  return body[k];
}
async function chainErr(fn) {
  try { return await fn(); } catch (e) {
    if (e instanceof JobError) throw e;
    throw new JobError(409, e.message.split("\n")[0]);
  }
}

async function refresh(dir, rec, c) {
  const j = await c.getJob(rec.job);
  if (j) rec.onchain = j;
  rec.updatedAt = new Date().toISOString();
  return saveJobRecord(dir, rec);
}

export async function initEscrow(dir, body = {}) {
  const c = client(body);
  return chainErr(() => c.initialize(kp(dir, body.adminKeypair)));
}

export async function setEscrowPaused(dir, body = {}) {
  const c = client(body);
  const sig = await chainErr(() => c.setPaused(kp(dir, body.adminKeypair), !!body.paused));
  return { paused: !!body.paused, signature: sig };
}

export async function openEscrowJob(dir, body = {}) {
  const c = client(body);
  const payer = kp(dir, body.payerKeypair);
  const jobId = body.jobId !== undefined ? BigInt(body.jobId) : BigInt("0x" + randomBytes(6).toString("hex"));
  const now = await c.chainTime();
  const deadline = body.deadline !== undefined ? Number(body.deadline) : now + Number(body.deadlineIn ?? 3600);
  let expected = body.manifestId ?? null;
  if (!expected && body.manifestFile) expected = transferManifestId(JSON.parse(readFileSync(String(body.manifestFile), "utf8")));
  const worker = String(need(body, "worker"));
  const receiptSigner = String(body.receiptSigner || payer.publicKey);
  const mint = String(need(body, "mint"));
  const amount = BigInt(need(body, "amount"));
  const challengeWindow = Number(body.challengeWindow ?? 0);
  const arbiter = body.arbiter ? String(body.arbiter) : undefined;
  const o = await chainErr(() => c.openJob(payer, { jobId, worker, receiptSigner, ...(arbiter ? { arbiter } : {}), mint, amount, deadline, challengeWindow, expectedManifest: expected }));
  const rec = {
    id: "ej_" + jobId.toString(16).padStart(12, "0"),
    job: o.job, vault: o.vault, jobId: jobId.toString(),
    payer: payer.publicKey, worker, receiptSigner, arbiter: arbiter || null, challengeWindow, mint, amount: amount.toString(), deadline,
    expectedManifest: expected, rpc: c.rpcUrl, programId: c.programId,
    signatures: { open: o.signature }, createdAt: new Date().toISOString(),
  };
  return refresh(dir, rec, c);
}

export async function escrowJobAction(dir, id, action, body = {}) {
  const rec = loadJobRecord(dir, id);
  const c = client({ rpc: body.rpc || rec.rpc, programId: rec.programId });
  rec.signatures = rec.signatures || {};
  if (action === "bind") {
    let m = body.manifestId;
    if (!m && body.manifestFile) m = transferManifestId(JSON.parse(readFileSync(String(body.manifestFile), "utf8")));
    if (!m) throw new JobError(400, "missing manifestId or manifestFile");
    rec.signatures.bind = await chainErr(() => c.bindManifest(kp(dir, body.payerKeypair), rec.job, m));
    rec.expectedManifest = m;
  } else if (action === "accept") {
    rec.signatures.accept = await chainErr(() => c.acceptJob(kp(dir, body.workerKeypair), rec.job));
  } else if (action === "cancel") {
    rec.signatures.cancel = await chainErr(() => c.cancelBeforeAccept(kp(dir, body.payerKeypair), rec.job));
  } else if (action === "refund") {
    rec.signatures.refund = await chainErr(() => c.refundAfterDeadline(kp(dir, body.feePayerKeypair), rec.job));
  } else if (action === "release") {
    rec.signatures.release = await chainErr(() => c.release(kp(dir, body.feePayerKeypair), rec.job));
  } else if (action === "dispute") {
    rec.signatures.dispute = await chainErr(() => c.disputeJob(kp(dir, body.payerKeypair), rec.job));
  } else if (action === "resolve") {
    if (body.payWorker === undefined) throw new JobError(400, "missing payWorker (boolean)");
    rec.signatures.resolve = await chainErr(() => c.resolveDispute(kp(dir, body.arbiterKeypair), rec.job, !!body.payWorker));
  } else if (action === "settle") {
    // After a transfer: verify the received file against the manifest, then
    // submit_receipt (receipt signer's signature) and release.
    const manifest = JSON.parse(readFileSync(String(need(body, "manifestFile")), "utf8"));
    const r = await chainErr(() => settleDelivery(c, {
      feePayer: kp(dir, body.feePayerKeypair),
      job: rec.job,
      manifest,
      filePath: String(need(body, "file")),
      receiptSigner: kp(dir, body.receiptSignerKeypair),
      release: body.release !== false,
    }));
    rec.delivery = { ok: r.submitted, reason: r.reason || null, manifestId: r.manifestId, checkedAt: new Date().toISOString() };
    if (r.submitSig) rec.signatures.submitReceipt = r.submitSig;
    if (r.releaseSig) rec.signatures.release = r.releaseSig;
    await refresh(dir, rec, c);
    return { ...rec, result: r };
  } else {
    throw new JobError(400, `unknown action ${action}`);
  }
  return refresh(dir, rec, c);
}

export async function getEscrowJob(dir, id, body = {}) {
  const rec = loadJobRecord(dir, id);
  const c = client({ rpc: body.rpc || rec.rpc, programId: rec.programId });
  return refresh(dir, rec, c);
}

export function listEscrowJobs(dir) {
  const d = join(dir, "escrow-jobs");
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(d, f), "utf8")));
}

export { associatedTokenAddress };
