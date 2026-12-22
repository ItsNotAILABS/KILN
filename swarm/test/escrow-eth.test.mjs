import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest, manifestId } from "../lib/transfer-manifest.mjs";
import { ethAddressFromPrivateKey, ethReceiptDigest, signEthDigest, buildEthDeliveryReceipt } from "../lib/escrow-eth.mjs";
import { compileV0Message, compileMessage, signMessage } from "../lib/escrow-tx.mjs";
import { generateKeypair } from "../lib/transfer-identity.mjs";

describe("escrow-eth off-chain glue & v0 tx codec", () => {
  it("derives the canonical Anvil #0 EVM address from private key", () => {
    const anvil0Pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    assert.equal(ethAddressFromPrivateKey(anvil0Pk), "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266");
  });

  it("produces a valid secp256k1 receipt for an intact delivery and refuses a tampered file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kiln-eth-escrow-"));
    try {
      const file = join(dir, "out.bin");
      writeFileSync(file, randomBytes(128 * 1024));
      const m = await buildManifest(file, {});
      const mid = manifestId(m);
      const pk = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
      const contract = "0x1111111111111111111111111111111111111111";

      const r = buildEthDeliveryReceipt({
        manifest: m, filePath: file, expectedManifest: mid,
        chainId: 31337, contractAddress: contract, jobId: 1n, privateKeyHex: pk,
      });
      assert.equal(r.ok, true);
      assert.equal(r.signer, "0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
      assert.equal(r.signature.length, 2 + 130);
      assert.equal(r.method, "submitReceiptAndRelease");
      assert.ok(r.calldata.startsWith("0x"));
      // Low-S check (EIP-2)
      const s = BigInt("0x" + r.signature.slice(66, 130));
      assert.ok(s <= 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n);

      // Tamper one byte: must refuse to sign
      const buf = readFileSync(file);
      buf[42] ^= 0xff;
      writeFileSync(file, buf);
      const bad = buildEthDeliveryReceipt({
        manifest: m, filePath: file, expectedManifest: mid,
        chainId: 31337, contractAddress: contract, jobId: 1n, privateKeyHex: pk,
      });
      assert.equal(bad.ok, false);
      assert.equal(bad.signature, undefined);
      assert.match(bad.reason, /chunk \d+ hash mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles both legacy and v0 versioned Solana messages with address lookup tables", () => {
    const payer = generateKeypair();
    const prog = generateKeypair().publicKey;
    const acctA = generateKeypair().publicKey;
    const lutKey = generateKeypair().publicKey;
    const recentBlockhash = "11111111111111111111111111111111";
    const ix = { programId: prog, keys: [{ pubkey: payer.publicKey, signer: true, writable: true }, { pubkey: acctA, signer: false, writable: true }], data: Buffer.from([1, 2, 3]) };

    const leg = compileMessage({ feePayer: payer.publicKey, instructions: [ix], recentBlockhash });
    assert.equal(leg.version, "legacy");
    assert.equal(leg.message[0], 1); // numSigners, no 0x80 prefix

    const v0 = compileV0Message({
      feePayer: payer.publicKey, instructions: [ix], recentBlockhash,
      addressLookupTables: [{ accountKey: lutKey, addresses: [acctA] }],
    });
    assert.equal(v0.version, 0);
    assert.equal(v0.message[0], 0x80); // v0 prefix
    const signed = signMessage(v0, [payer]);
    assert.ok(signed.transaction.length > 0 && signed.signature.length > 20);
  });
});
