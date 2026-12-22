/**
 * escrow-tx.mjs — dependency-free Solana transaction building for the
 * KILN receipt-gated escrow (legacy and v0 versioned messages, node:crypto only).
 *
 * - base58 via transfer-identity.mjs
 * - PDA derivation (findProgramAddress) with an ed25519 on-curve check
 * - legacy and v0 versioned transaction compile + multi-signer signing
 * - JSON-RPC helper that refuses mainnet
 */
import { createHash } from "node:crypto";
import { b58decode, b58encode, signBytes } from "./transfer-identity.mjs";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const ED25519_PROGRAM = "Ed25519SigVerify111111111111111111111111111";
export const INSTRUCTIONS_SYSVAR = "Sysvar1nstructions1111111111111111111111111";

export function sha256(...parts) {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

// ---- ed25519 on-curve check (for PDA derivation) ----
const P = (1n << 255n) - 19n;
const D = (() => {
  const inv = modpow(121666n, P - 2n, P);
  return mod(-121665n * inv, P);
})();
function mod(a, m) { const r = a % m; return r >= 0n ? r : r + m; }
function modpow(b, e, m) {
  let r = 1n; b = mod(b, m);
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
const SQRT_M1 = modpow(2n, (P - 1n) / 4n, P);

/** True if the 32 bytes decode to a point on ed25519 (Solana's PDA rule: off-curve => valid PDA). */
export function isOnCurve(bytes) {
  const b = Buffer.from(bytes);
  if (b.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(b[i]);
  y &= (1n << 255n) - 1n;
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = mod(y2 - 1n, P);
  const v = mod(D * y2 + 1n, P);
  const v3 = (v * v % P) * v % P;
  const v7 = (v3 * v3 % P) * v % P;
  let x = u * v3 % P * modpow(u * v7 % P, (P - 5n) / 8n, P) % P;
  const check = v * x % P * x % P;
  if (check === u) { /* ok */ }
  else if (check === mod(-u, P)) { x = x * SQRT_M1 % P; }
  else return false;
  return true;
}

export function createProgramAddress(seeds, programId) {
  const pid = b58decode(programId);
  const h = sha256(...seeds.map((s) => Buffer.from(s)), pid, Buffer.from("ProgramDerivedAddress"));
  if (isOnCurve(h)) throw new Error("createProgramAddress: address is on curve");
  return b58encode(h);
}

export function findProgramAddress(seeds, programId) {
  const pid = b58decode(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const h = sha256(...seeds.map((s) => Buffer.from(s)), Buffer.from([bump]), pid, Buffer.from("ProgramDerivedAddress"));
    if (!isOnCurve(h)) return { address: b58encode(h), bump };
  }
  throw new Error("findProgramAddress: no bump found");
}

export function associatedTokenAddress(owner, mint, tokenProgram = TOKEN_PROGRAM) {
  return findProgramAddress([b58decode(owner), b58decode(tokenProgram), b58decode(mint)], ASSOCIATED_TOKEN_PROGRAM).address;
}

export function compactU16(n) {
  const out = [];
  for (;;) {
    let b = n & 0x7f; n >>= 7;
    if (n) b |= 0x80;
    out.push(b);
    if (!n) return Buffer.from(out);
  }
}

function buildStaticKeys({ feePayer, instructions, exclude = new Set() }) {
  const meta = new Map();
  const order = [];
  const touch = (pubkey, signer, writable) => {
    if (exclude.has(pubkey) && !signer) return;
    if (!meta.has(pubkey)) { meta.set(pubkey, { signer: false, writable: false }); order.push(pubkey); }
    const m = meta.get(pubkey);
    m.signer = m.signer || signer;
    m.writable = m.writable || writable;
  };
  touch(feePayer, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys) touch(k.pubkey, !!k.signer, !!k.writable);
  }
  for (const ix of instructions) touch(ix.programId, false, false);
  const rank = (pk) => {
    if (pk === feePayer) return 0;
    const m = meta.get(pk);
    if (m.signer && m.writable) return 1;
    if (m.signer) return 2;
    if (m.writable) return 3;
    return 4;
  };
  const keys = [...order].sort((a, b) => rank(a) - rank(b) || order.indexOf(a) - order.indexOf(b));
  const numSigners = keys.filter((k) => meta.get(k).signer).length;
  const numRoSigned = keys.filter((k) => meta.get(k).signer && !meta.get(k).writable).length;
  const numRoUnsigned = keys.filter((k) => !meta.get(k).signer && !meta.get(k).writable).length;
  return { keys, numSigners, numRoSigned, numRoUnsigned };
}

/**
 * Compile a legacy message.
 * instructions: [{ programId, keys: [{ pubkey, signer, writable }], data }]
 */
export function compileMessage({ feePayer, instructions, recentBlockhash }) {
  const { keys, numSigners, numRoSigned, numRoUnsigned } = buildStaticKeys({ feePayer, instructions });
  const parts = [Buffer.from([numSigners, numRoSigned, numRoUnsigned]), compactU16(keys.length)];
  for (const k of keys) {
    const raw = b58decode(k);
    if (raw.length !== 32) throw new Error(`bad pubkey ${k}`);
    parts.push(raw);
  }
  parts.push(b58decode(recentBlockhash));
  parts.push(compactU16(instructions.length));
  for (const ix of instructions) {
    parts.push(Buffer.from([keys.indexOf(ix.programId)]));
    parts.push(compactU16(ix.keys.length));
    parts.push(Buffer.from(ix.keys.map((k) => keys.indexOf(k.pubkey))));
    const data = Buffer.from(ix.data || []);
    parts.push(compactU16(data.length), data);
  }
  return { message: Buffer.concat(parts), signerKeys: keys.slice(0, numSigners), version: "legacy" };
}

/**
 * Compile a Solana v0 versioned message (prefix byte 0x80).
 * Optional `addressLookupTables`: [{ accountKey, addresses: [pubkey, ...] }].
 * Non-signer, non-program accounts present in a lookup table are resolved via
 * the v0 addressTableLookups section; when no LUTs are passed, emits a valid
 * v0 message with 0 lookup tables.
 */
export function compileV0Message({ feePayer, instructions, recentBlockhash, addressLookupTables = [] }) {
  const programIds = new Set(instructions.map((ix) => ix.programId));
  const signerSet = new Set([feePayer]);
  const writableSet = new Set([feePayer]);
  for (const ix of instructions) {
    for (const k of ix.keys) {
      if (k.signer) signerSet.add(k.pubkey);
      if (k.writable) writableSet.add(k.pubkey);
    }
  }
  // Resolve eligible non-signer, non-program accounts through lookup tables.
  const lutMapped = new Set();
  const lookups = [];
  const lutWritableKeys = [];
  const lutReadonlyKeys = [];
  for (const lut of addressLookupTables) {
    const wIdx = [], rIdx = [];
    const addrMap = new Map((lut.addresses || []).map((a, i) => [a, i]));
    for (const ix of instructions) {
      for (const k of ix.keys) {
        if (signerSet.has(k.pubkey) || programIds.has(k.pubkey) || lutMapped.has(k.pubkey)) continue;
        if (!addrMap.has(k.pubkey)) continue;
        lutMapped.add(k.pubkey);
        if (writableSet.has(k.pubkey)) { wIdx.push(addrMap.get(k.pubkey)); lutWritableKeys.push(k.pubkey); }
        else { rIdx.push(addrMap.get(k.pubkey)); lutReadonlyKeys.push(k.pubkey); }
      }
    }
    if (wIdx.length || rIdx.length) {
      lookups.push({ accountKey: lut.accountKey, writableIndexes: wIdx, readonlyIndexes: rIdx });
    }
  }

  const { keys: staticKeys, numSigners, numRoSigned, numRoUnsigned } = buildStaticKeys({
    feePayer, instructions, exclude: lutMapped,
  });
  const allKeys = [...staticKeys, ...lutWritableKeys, ...lutReadonlyKeys];
  const indexOf = (pk) => {
    const i = allKeys.indexOf(pk);
    if (i < 0) throw new Error(`key missing from compiled table: ${pk}`);
    return i;
  };

  const parts = [
    Buffer.from([0x80]), // version 0 prefix (high bit set, version = 0)
    Buffer.from([numSigners, numRoSigned, numRoUnsigned]),
    compactU16(staticKeys.length),
  ];
  for (const k of staticKeys) {
    const raw = b58decode(k);
    if (raw.length !== 32) throw new Error(`bad pubkey ${k}`);
    parts.push(raw);
  }
  parts.push(b58decode(recentBlockhash));
  parts.push(compactU16(instructions.length));
  for (const ix of instructions) {
    parts.push(Buffer.from([indexOf(ix.programId)]));
    parts.push(compactU16(ix.keys.length));
    parts.push(Buffer.from(ix.keys.map((k) => indexOf(k.pubkey))));
    const data = Buffer.from(ix.data || []);
    parts.push(compactU16(data.length), data);
  }
  parts.push(compactU16(lookups.length));
  for (const l of lookups) {
    parts.push(b58decode(l.accountKey));
    parts.push(compactU16(l.writableIndexes.length), Buffer.from(l.writableIndexes));
    parts.push(compactU16(l.readonlyIndexes.length), Buffer.from(l.readonlyIndexes));
  }
  return { message: Buffer.concat(parts), signerKeys: staticKeys.slice(0, numSigners), version: 0 };
}

/** Sign a compiled message (legacy or v0) with keypairs (by public key) and serialize the wire tx. */
export function signMessage({ message, signerKeys }, keypairs) {
  const byPub = new Map(keypairs.map((k) => [k.publicKey, k]));
  const sigs = signerKeys.map((pk) => {
    const kp = byPub.get(pk);
    if (!kp) throw new Error(`missing signer keypair for ${pk}`);
    return signBytes(kp, message);
  });
  const tx = Buffer.concat([compactU16(sigs.length), ...sigs, message]);
  return { transaction: tx.toString("base64"), signature: b58encode(sigs[0]) };
}

/** Ed25519 precompile instruction verifying one signature over `message` (data in this instruction). */
export function ed25519VerifyIx({ publicKey, signature, message }) {
  const n = message.length;
  const header = Buffer.alloc(16);
  header[0] = 1; header[1] = 0;
  header.writeUInt16LE(16 + 32, 2); header.writeUInt16LE(0xffff, 4);
  header.writeUInt16LE(16, 6); header.writeUInt16LE(0xffff, 8);
  header.writeUInt16LE(16 + 32 + 64, 10); header.writeUInt16LE(n, 12); header.writeUInt16LE(0xffff, 14);
  return {
    programId: ED25519_PROGRAM,
    keys: [],
    data: Buffer.concat([header, b58decode(publicKey), Buffer.from(signature), Buffer.from(message)]),
  };
}

// ---- RPC ----
export const LOCAL_RPC = [/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/];
export const DEVNET_RPC = [/^https:\/\/api\.devnet\.solana\.com\/?$/];

export function assertAllowedRpc(url, { allowDevnet = process.env.KILN_ESCROW_ALLOW_DEVNET === "1" } = {}) {
  const s = String(url);
  if (LOCAL_RPC.some((re) => re.test(s))) return;
  if (allowDevnet && DEVNET_RPC.some((re) => re.test(s))) return;
  throw new Error(`refusing RPC: escrow tests and jobs run against a localhost validator only (never mainnet)`);
}

export function assertLocalRpc(url) {
  return assertAllowedRpc(url, { allowDevnet: false });
}

export async function rpc(url, method, params = []) {
  const res = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = await res.json();
  if (j.error) {
    const e = new Error(`${method}: ${j.error.message}${j.error.data?.logs ? "\n" + j.error.data.logs.join("\n") : ""}`);
    e.rpc = j.error;
    throw e;
  }
  return j.result;
}

export async function latestBlockhash(url) {
  const { value } = await rpc(url, "getLatestBlockhash", [{ commitment: "confirmed" }]);
  return value.blockhash;
}

export async function sendAndConfirm(url, transactionB64, { timeoutMs = 45_000 } = {}) {
  const sig = await rpc(url, "sendTransaction", [transactionB64, {
    encoding: "base64",
    preflightCommitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  }]);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await rpc(url, "getSignatureStatuses", [[sig], { searchTransactionHistory: true }]);
    const s = st.value[0];
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) {
      if (s.err) throw new Error(`transaction ${sig} failed: ${JSON.stringify(s.err)}`);
      return sig;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`transaction ${sig} not confirmed in ${timeoutMs} ms`);
}

export async function getAccountData(url, address) {
  const r = await rpc(url, "getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
  if (!r.value) return null;
  return Buffer.from(r.value.data[0], "base64");
}

export async function tokenBalance(url, tokenAccount) {
  try {
    const r = await rpc(url, "getTokenAccountBalance", [tokenAccount, { commitment: "confirmed" }]);
    return BigInt(r.value.amount);
  } catch {
    return 0n;
  }
}
