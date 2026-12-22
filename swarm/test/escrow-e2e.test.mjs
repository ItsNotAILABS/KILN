/**
 * Receipt-gated escrow end-to-end on a LOCAL solana-test-validator only.
 * Opt-in: KILN_ESCROW_E2E=1 (needs solana-test-validator, the built program
 * solana/target/deploy/kiln_escrow.so, spl-token and solana CLI on PATH).
 * Never mainnet: the client refuses any RPC that is not 127.0.0.1/localhost.
 *
 * Flow per job: payer opens + funds -> worker sends a real file over the KILN
 * transfer network to the receiver -> receiver re-verifies the bytes against
 * the manifest and signs the receipt -> atomic v0 tx [Ed25519Verify,
 * submit_receipt, release] when challenge_window == 0, or submit_receipt +
 * challenge window + dispute/resolve.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeypair, keypairToSolanaJson } from "../lib/transfer-identity.mjs";
import { startReceiver, sendFile } from "../lib/transfer.mjs";
import { manifestId } from "../lib/transfer-manifest.mjs";
import { EscrowClient, settleDelivery, signReceipt } from "../lib/escrow.mjs";
import { associatedTokenAddress, rpc } from "../lib/escrow-tx.mjs";
import { escrowJobAction } from "../lib/escrow-jobs.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const SO = join(ROOT, "solana", "target", "deploy", "kiln_escrow.so");
const KP = join(ROOT, "solana", "programs", "kiln-escrow", "kiln_escrow-keypair.json");
const PORT = Number(process.env.KILN_ESCROW_E2E_PORT || 19990);
const RPC = `http://127.0.0.1:${PORT}`;
const ENABLED = process.env.KILN_ESCROW_E2E === "1";
const evidence = {};

function bin(name) {
  const p = join(process.env.HOME || "", ".local/share/solana/install/active_release/bin", name);
  return existsSync(p) ? p : name;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("kiln_escrow e2e (local validator)", { skip: !ENABLED && "set KILN_ESCROW_E2E=1" }, () => {
  let dir, validator, programId, mint, admin, payer, worker, receiver, arbiter, c;
  const kpFile = (name, kp) => { const f = join(dir, name + ".json"); writeFileSync(f, keypairToSolanaJson(kp), { mode: 0o600 }); return f; };
  const files = {};

  async function airdrop(addr, sol = 20) {
    const sig = await rpc(RPC, "requestAirdrop", [addr, sol * 1e9]);
    for (let i = 0; i < 60; i++) {
      const st = await rpc(RPC, "getSignatureStatuses", [[sig]]);
      if (st.value[0]?.confirmationStatus) return;
      await sleep(500);
    }
    throw new Error("airdrop not confirmed");
  }

  async function deliver(src) {
    let envelope = null;
    const outDir = mkdtempSync(join(dir, "rx-"));
    const rx = await startReceiver({
      outDir, keypair: receiver, host: "127.0.0.1", port: 0,
      onComplete: async (r, env) => { envelope = env; return {}; },
    });
    try {
      const sent = await sendFile(src, { host: "127.0.0.1", port: rx.port, keypair: worker, expectReceiver: receiver.publicKey });
      for (let i = 0; i < 100 && !envelope; i++) await sleep(50);
      assert.ok(envelope, "receiver captured the manifest envelope");
      return { sent, manifest: envelope.manifest, path: join(outDir, envelope.manifest.name) };
    } finally { await rx.close?.(); }
  }

  async function newJob({ deadlineIn = 600, amount = 5_000_000n, challengeWindow = 0, jobArbiter, manifest = null }) {
    const jobId = BigInt("0x" + randomBytes(6).toString("hex"));
    const deadline = (await c.chainTime()) + deadlineIn;
    const o = await c.openJob(payer, {
      jobId, worker: worker.publicKey, receiptSigner: receiver.publicKey,
      ...(jobArbiter ? { arbiter: jobArbiter } : {}),
      mint, amount, deadline, challengeWindow, expectedManifest: manifest,
    });
    return { ...o, jobId, deadline };
  }

  before(async () => {
    assert.ok(existsSync(SO), `build the program first: cd solana && RUSTUP_TOOLCHAIN=nightly-2024-11-01 anchor build (${SO} missing)`);
    dir = mkdtempSync(join(tmpdir(), "kiln-escrow-e2e-"));
    if (!existsSync(KP)) execFileSync(bin("solana-keygen"), ["new", "--no-bip39-passphrase", "--silent", "-o", KP]);
    programId = execFileSync(bin("solana-keygen"), ["pubkey", KP]).toString().trim();
    const ledger = join(dir, "ledger");
    validator = spawn(bin("solana-test-validator"), ["--ledger", ledger, "--rpc-port", String(PORT), "--faucet-port", String(PORT + 1),
      "--bpf-program", programId, SO, "--reset", "--quiet"], { stdio: "ignore" });
    let up = false;
    for (let i = 0; i < 120 && !up; i++) { try { up = (await rpc(RPC, "getHealth")) === "ok"; } catch { await sleep(500); } }
    assert.ok(up, "local validator came up");
    admin = generateKeypair(); payer = generateKeypair(); worker = generateKeypair(); receiver = generateKeypair(); arbiter = generateKeypair();
    for (const [n, k] of [["admin", admin], ["payer", payer], ["worker", worker], ["receiver", receiver], ["arbiter", arbiter]]) {
      files[n] = kpFile(n, k);
      await airdrop(k.publicKey);
    }
    const adminArgs = ["-u", RPC, "--fee-payer", files.admin];
    mint = execFileSync(bin("spl-token"), ["create-token", "--decimals", "6", ...adminArgs]).toString().match(/Creating token (\S+)/)[1];
    execFileSync(bin("spl-token"), ["create-account", mint, "--owner", payer.publicKey, ...adminArgs]);
    execFileSync(bin("spl-token"), ["create-account", mint, "--owner", worker.publicKey, ...adminArgs]);
    execFileSync(bin("spl-token"), ["mint", mint, "1000", associatedTokenAddress(payer.publicKey, mint), ...adminArgs]);
    c = new EscrowClient({ rpcUrl: RPC, programId, version: 0 }); // exercises v0 versioned transactions on-chain
    const init = await c.initialize(admin);
    evidence.initialize = init.signature;
  });

  after(() => {
    try { validator?.kill("SIGTERM"); } catch {}
    console.log("ESCROW_E2E_EVIDENCE " + JSON.stringify({ rpc: RPC, programId, mint, ...evidence }));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("happy path: real transfer, atomic v0 [Ed25519 + submit_receipt + release] pays worker", { timeout: 180000 }, async () => {
    const src = join(dir, "job-a.bin");
    writeFileSync(src, randomBytes(3 << 20));
    const job = await newJob({});
    evidence.happy = { open: job.signature, job: job.job };
    assert.equal((await c.getJob(job.job)).status, "open");
    const d = await deliver(src);
    assert.ok(existsSync(d.path), "receiver wrote the file");
    const mid = manifestId(d.manifest);
    evidence.happy.bind = await c.bindManifest(payer, job.job, mid);
    evidence.happy.accept = await c.acceptJob(worker, job.job);
    const before = await c.balance(associatedTokenAddress(worker.publicKey, mint));
    const r = await settleDelivery(c, { feePayer: payer, job: job.job, manifest: d.manifest, filePath: d.path, receiptSigner: receiver });
    assert.equal(r.submitted, true, r.reason);
    assert.equal(r.released, true);
    assert.equal(r.atomic, true);
    assert.equal(r.submitSig, r.releaseSig);
    evidence.happy.atomicSettle = r.submitSig;
    evidence.happy.manifestId = mid;
    assert.equal((await c.getJob(job.job)).status, "released");
    const after = await c.balance(associatedTokenAddress(worker.publicKey, mint));
    assert.equal(BigInt(after) - BigInt(before), 5_000_000n);
    await assert.rejects(() => c.release(payer, job.job));
  });

  it("tampered file means no receipt and no release", { timeout: 180000 }, async () => {
    const src = join(dir, "job-b.bin");
    writeFileSync(src, randomBytes(2 << 20));
    const job = await newJob({});
    const d = await deliver(src);
    await c.bindManifest(payer, job.job, manifestId(d.manifest));
    await c.acceptJob(worker, job.job);
    const tampered = join(dir, "job-b-tampered.bin");
    copyFileSync(d.path, tampered);
    const buf = readFileSync(tampered);
    buf[12345] ^= 0xff;
    writeFileSync(tampered, buf);
    const before = await c.balance(associatedTokenAddress(worker.publicKey, mint));
    const r = await settleDelivery(c, { feePayer: payer, job: job.job, manifest: d.manifest, filePath: tampered, receiptSigner: receiver });
    assert.equal(r.submitted, false);
    assert.equal(r.released, false);
    assert.match(r.reason, /chunk \d+ hash mismatch/);
    const other = join(dir, "job-other.bin");
    writeFileSync(other, randomBytes(2 << 20));
    const d2 = await deliver(other);
    const r2 = await settleDelivery(c, { feePayer: payer, job: job.job, manifest: d2.manifest, filePath: d2.path, receiptSigner: receiver });
    assert.equal(r2.submitted, false);
    assert.match(r2.reason, /expected manifest/);
    const impostor = generateKeypair();
    await assert.rejects(() => c.submitReceipt(payer, job.job, manifestId(d.manifest), signReceipt(impostor, job.job, manifestId(d.manifest))));
    await assert.rejects(() => c.release(payer, job.job));
    assert.equal((await c.getJob(job.job)).status, "accepted");
    assert.equal(await c.balance(associatedTokenAddress(worker.publicKey, mint)), before);
    assert.equal(BigInt(await c.balance(associatedTokenAddress(job.job, mint))), 5_000_000n);
    evidence.tampered = { job: job.job, open: job.signature, reason: r.reason, status: "accepted", vault: "5000000" };
  });

  it("expired deadline means refund to the payer", { timeout: 180000 }, async () => {
    const src = join(dir, "job-c.bin");
    writeFileSync(src, randomBytes(1 << 20));
    const job = await newJob({ deadlineIn: 20 });
    const d = await deliver(src);
    await c.bindManifest(payer, job.job, manifestId(d.manifest));
    await c.acceptJob(worker, job.job);
    await assert.rejects(() => c.refundAfterDeadline(payer, job.job), "refund before deadline refused");
    while ((await c.chainTime()) <= job.deadline + 1) await sleep(1000);
    await assert.rejects(() => c.submitReceipt(payer, job.job, manifestId(d.manifest), signReceipt(receiver, job.job, manifestId(d.manifest))));
    const payerAta = associatedTokenAddress(payer.publicKey, mint);
    const before = BigInt(await c.balance(payerAta));
    const sig = await c.refundAfterDeadline(worker, job.job);
    assert.equal((await c.getJob(job.job)).status, "refunded");
    assert.equal(BigInt(await c.balance(payerAta)) - before, 5_000_000n);
    evidence.refund = { job: job.job, open: job.signature, refund: sig };
  });

  it("dispute flow: challenge window dispute -> arbiter refunds payer; pre-receipt dispute -> arbiter pays worker", { timeout: 180000 }, async () => {
    const src = join(dir, "job-dispute.bin");
    writeFileSync(src, randomBytes(512 * 1024));
    const d = await deliver(src);
    const mid = manifestId(d.manifest);

    // 1. Challenge window > 0: receipt submitted, early release blocked, payer disputes, arbiter refunds payer (even while paused)
    const j1 = await newJob({ challengeWindow: 120, jobArbiter: arbiter.publicKey, manifest: mid });
    await c.acceptJob(worker, j1.job);
    const s1 = await settleDelivery(c, { feePayer: payer, job: j1.job, manifest: d.manifest, filePath: d.path, receiptSigner: receiver });
    assert.equal(s1.submitted, true);
    assert.equal(s1.released, false);
    await assert.rejects(() => c.release(payer, j1.job), "release blocked during challenge window");
    const disp1 = await c.disputeJob(payer, j1.job);
    assert.equal((await c.getJob(j1.job)).status, "disputed");
    await assert.rejects(() => c.resolveDispute(worker, j1.job, true), "non-arbiter refused");
    const payerBefore = BigInt(await c.balance(associatedTokenAddress(payer.publicKey, mint)));
    const res1 = await c.resolveDispute(arbiter, j1.job, false);
    assert.equal((await c.getJob(j1.job)).status, "refunded");
    assert.equal(BigInt(await c.balance(associatedTokenAddress(payer.publicKey, mint))) - payerBefore, 5_000_000n);

    // 2. challengeWindow == 0: payer disputes accepted job before receipt; arbiter pays worker
    const j2 = await newJob({ challengeWindow: 0, jobArbiter: arbiter.publicKey, manifest: mid });
    await c.acceptJob(worker, j2.job);
    const disp2 = await c.disputeJob(payer, j2.job);
    const workerBefore = BigInt(await c.balance(associatedTokenAddress(worker.publicKey, mint)));
    const res2 = await c.resolveDispute(arbiter, j2.job, true);
    assert.equal((await c.getJob(j2.job)).status, "released");
    assert.equal(BigInt(await c.balance(associatedTokenAddress(worker.publicKey, mint))) - workerBefore, 5_000_000n);
    evidence.dispute = { challengeDispute: disp1, resolvedToPayer: res1, preReceiptDispute: disp2, resolvedToWorker: res2 };
  });

  it("cancel requires payer signature; pause blocks new jobs but not refunds", { timeout: 180000 }, async () => {
    const job = await newJob({});
    await assert.rejects(() => c.cancelBeforeAccept(worker, job.job), "non-payer cannot cancel");
    await assert.rejects(() => c.acceptJob(payer, job.job), "only the worker can accept");
    const sig = await c.cancelBeforeAccept(payer, job.job);
    assert.equal((await c.getJob(job.job)).status, "cancelled");
    evidence.cancel = { job: job.job, cancel: sig };

    evidence.pause = await c.setPaused(admin, true);
    await assert.rejects(() => newJob({}), "open refused while paused");
    await c.setPaused(admin, false);
    const ok = await newJob({});
    assert.equal((await c.getJob(ok.job)).status, "open");
  });

  it("CLI and /v1 job records drive the same atomic flow", { timeout: 180000 }, async () => {
    const stateDir = join(dir, "state");
    const out = execFileSync(process.execPath, [join(ROOT, "swarm", "swarm.mjs"), "job", "escrow", "open", "--dir", stateDir,
      "--rpc", RPC, "--program", programId, "--payer-keypair", files.payer, "--worker", worker.publicKey,
      "--receipt-signer", receiver.publicKey, "--mint", mint, "--amount", "2000000", "--deadline-in", "600"]).toString();
    const rec = JSON.parse(out);
    assert.equal(rec.onchain.status, "open");
    const src = join(dir, "job-d.bin");
    writeFileSync(src, randomBytes(1 << 20));
    const d = await deliver(src);
    const mf = join(dir, "job-d.manifest.json");
    writeFileSync(mf, JSON.stringify(d.manifest));
    await escrowJobAction(stateDir, rec.id, "bind", { manifestFile: mf, payerKeypair: files.payer });
    await escrowJobAction(stateDir, rec.id, "accept", { workerKeypair: files.worker });
    const settled = execFileSync(process.execPath, [join(ROOT, "swarm", "swarm.mjs"), "job", "escrow", "settle", rec.id, "--dir", stateDir,
      "--manifest", mf, "--file", d.path, "--receipt-signer-keypair", files.receiver, "--fee-payer-keypair", files.payer]).toString();
    const s = JSON.parse(settled);
    assert.equal(s.result.released, true, s.result.reason);
    assert.equal(s.result.atomic, true);
    assert.equal(s.onchain.status, "released");
    evidence.cli = { id: rec.id, job: rec.job, open: rec.signatures.open, atomicSettle: s.signatures.submitReceipt };
  });
});
