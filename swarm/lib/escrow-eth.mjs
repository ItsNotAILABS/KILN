/**
 * escrow-eth.mjs — dependency-free off-chain glue for KilnEscrow.sol.
 *
 * Bridges a verified KILN agent transfer delivery to an EVM secp256k1 receipt
 * matching KilnEscrow.receiptDigest(jobId, manifestId):
 *   inner  = keccak256("kiln-escrow/1:receipt" || uint256(chainId) || address(contract) || uint256(jobId) || bytes32(manifestId))
 *   digest = keccak256("\x19Ethereum Signed Message:\n32" || inner)
 *
 * Uses node:crypto + BigInt secp256k1 (RFC 6979 deterministic nonce, low-S per
 * EIP-2) and l1/lib/keccak.mjs. Refuses non-local RPCs for submission.
 */
import { createECDH, createHmac } from "node:crypto";
import { keccak256 } from "../../l1/lib/keccak.mjs";
import { verifyDelivery } from "./escrow.mjs";

const PREFIX = Buffer.from("kiln-escrow/1:receipt", "utf8");
const ETH_PREFIX = Buffer.from("\x19Ethereum Signed Message:\n32", "utf8");

// secp256k1 curve parameters
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const Gx = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const Gy = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

const mod = (a, m) => { const r = a % m; return r >= 0n ? r : r + m; };
function modInv(a, m) {
  let t = 0n, newT = 1n, r = m, newR = mod(a, m);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) throw new Error("not invertible");
  return t < 0n ? t + m : t;
}
function ptAdd(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a[0] === b[0]) {
    if (a[1] !== b[1]) return null;
    const l = mod(3n * a[0] * a[0] * modInv(2n * a[1], P), P);
    const x = mod(l * l - 2n * a[0], P);
    return [x, mod(l * (a[0] - x) - a[1], P)];
  }
  const l = mod((b[1] - a[1]) * modInv(b[0] - a[0], P), P);
  const x = mod(l * l - a[0] - b[0], P);
  return [x, mod(l * (a[0] - x) - a[1], P)];
}
function ptMul(k, pt = [Gx, Gy]) {
  let r = null, a = pt, e = mod(k, N);
  while (e > 0n) {
    if (e & 1n) r = ptAdd(r, a);
    a = ptAdd(a, a);
    e >>= 1n;
  }
  return r;
}
function toBytes32(n) {
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
}
function cleanHex(h, bytes) {
  const s = String(h).replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]+$/.test(s) || s.length !== bytes * 2) throw new Error(`expected ${bytes}-byte hex`);
  return s;
}
function u256Buf(v) {
  const n = BigInt(v);
  if (n < 0n) throw new Error("uint256 must be non-negative");
  return toBytes32(n);
}

/** Derive the checksum-free lowercase 0x... EVM address from a 32-byte private key hex. */
export function ethAddressFromPrivateKey(privateKeyHex) {
  const pk = Buffer.from(cleanHex(privateKeyHex, 32), "hex");
  const ecdh = createECDH("secp256k1");
  ecdh.setPrivateKey(pk);
  const uncompressed = ecdh.getPublicKey(null, "uncompressed"); // 65 bytes: 0x04 || x || y
  const hash = keccak256(uncompressed.subarray(1));
  return "0x" + hash.subarray(12).toString("hex");
}

/** Compute the exact EIP-191 digest that KilnEscrow.receiptDigest returns. */
export function ethReceiptDigest({ chainId, contractAddress, jobId, manifestId }) {
  const addr = Buffer.from(cleanHex(contractAddress, 20), "hex");
  const manifest = Buffer.from(cleanHex(manifestId, 32), "hex");
  const inner = keccak256(Buffer.concat([PREFIX, u256Buf(chainId), addr, u256Buf(jobId), manifest]));
  return keccak256(Buffer.concat([ETH_PREFIX, inner]));
}

// RFC 6979 deterministic nonce (HMAC-SHA256) for secp256k1.
function rfc6979k(privBytes, hashBytes) {
  const hmac = (key, ...msgs) => {
    const h = createHmac("sha256", key);
    for (const m of msgs) h.update(m);
    return h.digest();
  };
  let V = Buffer.alloc(32, 0x01);
  let K = Buffer.alloc(32, 0x00);
  K = hmac(K, V, Buffer.from([0x00]), privBytes, hashBytes);
  V = hmac(K, V);
  K = hmac(K, V, Buffer.from([0x01]), privBytes, hashBytes);
  V = hmac(K, V);
  for (;;) {
    V = hmac(K, V);
    const k = BigInt("0x" + V.toString("hex"));
    if (k >= 1n && k < N) return k;
    K = hmac(K, V, Buffer.from([0x00]));
    V = hmac(K, V);
  }
}

/** Sign a 32-byte digest with secp256k1, returning 65-byte 0x-hex (r || s || v) with low-S. */
export function signEthDigest(privateKeyHex, digest) {
  const privBytes = Buffer.from(cleanHex(privateKeyHex, 32), "hex");
  const d = BigInt("0x" + privBytes.toString("hex"));
  const h = Buffer.isBuffer(digest) ? digest : Buffer.from(cleanHex(digest, 32), "hex");
  const z = BigInt("0x" + h.toString("hex"));
  const k = rfc6979k(privBytes, h);
  const R = ptMul(k);
  const r = mod(R[0], N);
  if (r === 0n) throw new Error("degenerate r");
  let s = mod(modInv(k, N) * (z + r * d), N);
  let recId = Number(R[1] & 1n) | (R[0] >= N ? 2 : 0);
  if (s > HALF_N) {
    s = N - s;
    recId ^= 1;
  }
  const v = 27 + recId;
  return "0x" + Buffer.concat([toBytes32(r), toBytes32(s), Buffer.from([v])]).toString("hex");
}

function encodeReceiptCall(selectorSig, jobId, manifestId, signatureHex) {
  const selector = keccak256(Buffer.from(selectorSig, "utf8")).subarray(0, 4);
  const sigBytes = Buffer.from(cleanHex(signatureHex, 65), "hex");
  const paddedSig = Buffer.concat([sigBytes, Buffer.alloc(32 - (sigBytes.length % 32))]);
  return "0x" + Buffer.concat([
    selector,
    u256Buf(jobId),
    Buffer.from(cleanHex(manifestId, 32), "hex"),
    u256Buf(96), // offset to bytes
    u256Buf(sigBytes.length),
    paddedSig,
  ]).toString("hex");
}

/**
 * Off-chain glue for KilnEscrow.sol: re-verify the delivered file against the
 * transfer manifest; if intact, sign the EVM secp256k1 receipt and return the
 * ABI-encoded calldata for `submitReceiptAndRelease` (atomic) or `submitReceipt`.
 * Refuses to sign if the file is tampered or does not match `expectedManifest`.
 */
export function buildEthDeliveryReceipt({
  manifest, filePath, expectedManifest = null,
  chainId, contractAddress, jobId, privateKeyHex, atomicRelease = true,
}) {
  const v = verifyDelivery({ manifest, filePath });
  if (!v.ok) return { ok: false, reason: v.reason, manifestId: v.manifestId };
  if (expectedManifest) {
    const exp = cleanHex(expectedManifest, 32);
    if (exp !== "0".repeat(64) && exp !== v.manifestId) {
      return { ok: false, reason: "delivered manifest differs from the job's expected manifest", manifestId: v.manifestId };
    }
  }
  const digest = ethReceiptDigest({ chainId, contractAddress, jobId, manifestId: v.manifestId });
  const signature = signEthDigest(privateKeyHex, digest);
  const signer = ethAddressFromPrivateKey(privateKeyHex);
  const fnSig = atomicRelease
    ? "submitReceiptAndRelease(uint256,bytes32,bytes)"
    : "submitReceipt(uint256,bytes32,bytes)";
  const calldata = encodeReceiptCall(fnSig, jobId, v.manifestId, signature);
  return {
    ok: true,
    manifestId: "0x" + v.manifestId,
    digest: "0x" + digest.toString("hex"),
    signature,
    signer,
    method: atomicRelease ? "submitReceiptAndRelease" : "submitReceipt",
    calldata,
  };
}
