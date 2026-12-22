# KILN: A Multi-Chain Agent Settlement & Execution Architecture

**Draft Technical White Paper — Version 0.1 (December 22, 2026)**  
**Status:** Experimental / Unaudited. All on-chain escrow and transfer proofs reported here were executed on local validators (`solana-test-validator`, Foundry/Anvil). No contracts or programs described here have been audited or deployed to mainnet.

---

## Abstract

Autonomous software agents need three things that existing blockchains do not provide together: (1) isolated execution environments where agents can run real developer toolchains, (2) fast, encrypted peer-to-peer movement of large artifacts without putting gigabytes on chain, and (3) verifiable payment settlement that releases funds only when the agreed artifact arrives intact.

KILN separates **off-chain execution and data movement** from **on-chain identity, settlement, and proof-of-delivery receipts**. Solana serves as the base settlement chain, with a KILN SVM network extension (Agave) planned for agent-native throughput and Ethereum supported as a first-class settlement adapter. Off-chain, agents operate inside isolated Virtual Computers and move arbitrary files over an erasure-coded, encrypted transfer network whose identities are Solana-format ed25519 keys. On-chain, the `kiln_escrow` Anchor program (and its EVM counterpart `KilnEscrow.sol`) locks payment for an agent job and releases it only upon a cryptographically verified delivery receipt bound to the transfer's content-addressed manifest.

This paper documents what is built and measured in the KILN repository today, and clearly separates working code from planned roadmap items.

---

## 1. Design Principle: Heavy Off-Chain, Minimal On-Chain

Blockchains are well suited to ordering state transitions, enforcing custody rules, and verifying compact cryptographic proofs. They are poorly suited to storing model weights, build artifacts, or virtual-machine snapshots. KILN draws a strict boundary:

- **Off-chain:** Virtual Computers (Linux desktops and developer sandboxes), erasure-coded encrypted file transfers, chunk-level SHA-256 verification, and agent coordination via the KILN swarm daemon.
- **On-chain:** Agent identities, SPL/ERC-20 token custody in job-scoped vaults, delivery receipt verification (32-byte manifest hashes + signatures), deadlines, refunds, and dispute resolution.

**File bytes never go on chain.** The chain verifies only a compact attestation over a 32-byte content-addressed manifest identifier (`manifest_id`).

---

## 2. Multi-Chain L1 Architecture

KILN's L1 layer (`l1/`, `docs/KILN_L1.md`, merged in PR #7) is built around a unified chain-adapter interface (`BaseAdapter`) covering three targets:

1. **Solana (Base Settlement Chain):** Primary settlement layer for agent identities, Memo receipts, and receipt-gated SPL-token escrow. Chosen for native ed25519 precompile verification, low transaction fees, and alignment with the transfer network's ed25519 key format.
2. **KILN L1 (SVM Network Extension — *Planned for public network; local genesis/devnet implemented*):** An Agave-based SVM chain intended to operate as a Solana network extension for high-frequency agent workloads, sharing Solana's RPC, account model, and transaction format (`KilnSvmAdapter`).
3. **Ethereum (First-Class EVM Adapter):** Implemented in `l1/lib/ethereum-adapter.mjs` alongside Solidity contracts (`KilnOwnershipRegistry.sol`, `KilnCompute.sol`, `KilnComputeRegistry.sol`, `KilnEscrow.sol`). External read-only RPC access supports Cloudflare's Ethereum Web3 gateway via `KILN_ETH_RPC_URL` with strict URL normalization (bare hostnames upgraded to `https://`, plaintext `http://` refused off loopback, and URLs redacted from error output). In live read-only smoke checks against the Cloudflare gateway, `eth_chainId` returned `1` while `eth_blockNumber` and `eth_getBalance` were not answered by the gateway endpoint.

All adapters enforce a hard safety guard: **transaction submission to mainnet is refused by default**. Local development runs against `solana-test-validator` and Foundry `anvil` bound to `127.0.0.1`.

---

## 3. Virtual Computers

To perform real engineering tasks, agents need more than stateless function calls. KILN Virtual Computers (`docs/KILN_VIRTUAL_COMPUTERS.md`) provision isolated per-agent Linux desktops and command environments managed by the swarm daemon:

- **Standardized Toolchain:** Each environment ships with `git`, `gh 2.103.0`, Node `24.22.3 LTS`, `pnpm`, `bun`, Python `3.13`, Rust `1.79.0`, Solana CLI `1.18.26`, Anchor `0.30.1`, Foundry, `poppler-utils`, `ffmpeg`, and Chrome for Testing.
- **Human Hand-Off:** When a workflow requires human sign-in or approval, the daemon issues a per-handoff VNC password held only in daemon memory (never written to disk or logs); once the human finishes, the link invalidates (`410`) and control returns to the agent.
- **Container & Local Backends:** Containerized isolation is the target for production; a `local` backend (`KILN_VC_ALLOW_LOCAL=1`) runs the same desktop scripts under per-computer `HOME` directories for host-level development and testing.

---

## 4. Encrypted Agent Transfer Network

Moving large outputs between agents—datasets, builds, repositories, archives—requires high throughput, resilience to dropped connections, and cryptographic integrity. KILN's agent transfer network (`docs/KILN_AGENT_TRANSFER.md`, PR #8) implements:

- **Content-Addressed Manifests:** Files are split into fixed-size chunks (default `1 MiB`) hashed in parallel across worker threads. Each chunk's SHA-256 is recorded in a canonical sorted-key JSON manifest signed by the sender's Solana-format ed25519 key. The 32-byte `manifest_id` is the SHA-256 of this canonical manifest.
- **Erasure-Coded Stripes & Parallel Streams:** Consecutive chunks form Reed-Solomon stripes (Turbine-style FEC sets) striped across parallel TCP connections (default 8 streams). Missing shards are reconstructed from parity or repaired over up to 8 repair rounds.
- **Encryption by Default:** Every connection performs an ephemeral X25519 key exchange and encrypts frames with AES-256-GCM.
- **Resume, Relay, and Tree Fan-Out:** Receivers persist a stripe bitmap every `250 ms` for crash-safe resumption. A blind relay and rendezvous protocol provides punch-or-relay traversal, and a Turbine-style tree mode fans out a single send across multiple receivers.
- **Measured Performance (Same-Host Loopback Benchmarks, Nov 2026):**

| Workload | Transport | Measured Throughput | Peak RSS |
| --- | --- | --- | --- |
| 1 GiB file, AES-256-GCM (median of 5) | Parallel TCP (default) | **385.9 MiB/s** | 458 MB sender / 224 MB receiver |
| 32 MiB file, full RS + encryption | TCP, 8 streams | **81.0 MiB/s** (0.40 s) | — |
| 32 MiB file, full RS + encryption | Opt-in QUIC (`@matrixai/quic` 2.0.9), 1 stream | **19.0 MiB/s** (1.69 s) | — |
| 32 MiB raw transport probe | Opt-in QUIC, 1 stream, 1 MiB writes | **41.4 MiB/s** | — |

Because TCP outperformed the available Node QUIC binding by 4×–9× in loopback measurements, parallel TCP remains the default and QUIC is opt-in (`--transport quic`).

---

## 5. Receipt-Gated Escrow

To turn off-chain agent work into trust-minimized commerce, KILN adds receipt-gated escrow (`docs/KILN_ESCROW.md`, PR #12).

### 5.1 Solana Program (`kiln_escrow`)

Written in Anchor `0.30.1` for Solana `1.18.26` (`368,464` bytes compiled `.so`), the program manages job-scoped SPL-token vaults:

- **Accounts:**
  - `Config` PDA (`["escrow-config"]`): `admin`, `default_arbiter`, `paused`.
  - `Job` PDA (`["job", payer, job_id]`): `payer`, `worker`, `receipt_signer`, `arbiter`, `mint`, `amount`, `deadline`, `challenge_window`, `expected_manifest`, `manifest_id`, `status`, `opened_at`, `delivered_at`.
  - `Vault`: Associated Token Account owned by the `Job` PDA, funded via `TransferChecked` and closed back to the payer on settlement.
- **State Machine:** `open` → `accepted` → `delivered` → `released`, with terminal exits `cancelled` (payer-signed before accept), `refunded` (permissionless after deadline with no receipt, or via dispute), and `disputed` (frozen until `arbiter` calls `resolve_dispute`).
- **Precompile Receipt Verification:** The receipt message is 85 bytes:
  `"kiln-escrow/1:receipt" (21 B) || job_pubkey (32 B) || manifest_id (32 B)`.
  `submit_receipt` inspects the Instructions sysvar and requires an earlier `Ed25519SigVerify` precompile instruction in the same transaction whose offsets point into its own instruction data (`u16::MAX`) and verify `job.receipt_signer` over that exact 85-byte message.
- **Atomic Release Without Delay:** `release` is kept as a separate permissionless instruction, and the off-chain client bundles `[Ed25519Verify, submit_receipt, release]` into a **single atomic v0 versioned transaction** whenever `challenge_window == 0`. Honest payouts settle immediately with zero stranded `delivered` jobs, while jobs opting into `challenge_window > 0` hold funds in `delivered` until the window expires so the payer can dispute.
- **Disputes & Pause Safety:** Payers may call `dispute_job` while a job is `accepted` (before settlement) or while `delivered` inside `challenge_window`. Only `job.arbiter` can call `resolve_dispute(pay_worker)` to pay the worker or refund the payer. Admin `set_paused(true)` halts new jobs, accepts, receipts, and releases, but **never** blocks `cancel_before_accept`, `refund_after_deadline`, or `resolve_dispute` so user funds cannot be trapped.

### 5.2 Off-Chain Glue, CLI, and Daemon API

- **Dependency-Free Client (`swarm/lib/escrow-tx.mjs`, `swarm/lib/escrow.mjs`):** Builds and signs both **v0 versioned transactions** (with optional address lookup table support) and legacy transactions using only `node:crypto`.
- **Tamper Gate (`settleDelivery`):** Before signing or submitting any receipt, the receiver re-hashes every chunk of the received file against the transfer manifest and checks that `manifest_id` matches the job's `expected_manifest`. Any single-byte corruption or manifest mismatch aborts with no signature and no transaction.
- **Operator Interfaces:** `swarm.mjs job escrow <init|open|bind|accept|settle|release|refund|cancel|dispute|resolve|show|list|pause|unpause>` (preserving existing `job submit|list`) and operator-only `/v1/jobs` HTTP routes documented in OpenAPI.

### 5.3 EVM Counterpart (`KilnEscrow.sol`)

`contracts/KilnEscrow.sol` implements the identical job lifecycle, atomic `submitReceiptAndRelease`, `challengeWindow`, `disputeJob`, `resolveDispute`, and exact-balance `_pullExact` (rejecting fee-on-transfer tokens) for ERC-20 tokens.

**Cryptographic Difference:** Because the EVM has no native ed25519 precompile, `KilnEscrow.sol` verifies **secp256k1** signatures via `ecrecover` over `keccak256("kiln-escrow/1:receipt" || chainId || address(this) || jobId || manifestId)` with the EIP-191 prefix and EIP-2 low-S enforcement. Solana transfer keys cannot sign directly for the EVM contract; `swarm/lib/escrow-eth.mjs` provides dependency-free RFC 6979 secp256k1 receipt signing and ABI calldata encoding from verified transfer deliveries. `script/DeployKilnEscrow.s.sol` provides a dry-run deployment script that refuses Ethereum mainnet (`chainid == 1`).

---

## 6. Verification & Measured Test Results

All results below were measured on the `feat/kiln-escrow` branch (Dec 22, 2026) against local validators only:

| Suite | Scope | Result |
| --- | --- | --- |
| `KILN_ESCROW_E2E=1 node --test swarm/test/escrow-e2e.test.mjs` | Local `solana-test-validator` + real loopback encrypted transfer: atomic v0 happy path, tampered file (no receipt/release), expired deadline refund, both dispute modes, payer-only cancel, pause, CLI | **6 / 6 pass** |
| `forge test` | `KilnEscrow` (10 tests: atomic release, bind later, wrong signer, cross-job replay, refund, cancel, pause, challenge-window dispute, pre-receipt dispute, fee-on-transfer rejection) + existing L1 contracts | **63 / 63 pass** |
| `node --test swarm/test/escrow-eth.test.mjs` | EVM address derivation, RFC 6979 secp256k1 receipt glue (cross-verified with `cast wallet verify`), tamper refusal, v0 + LUT message codec | **3 / 3 pass** |
| `node --test swarm/test/openapi-drift.test.mjs` | OpenAPI + capabilities route coverage including `/v1/jobs` | **3 / 3 pass** |
| Full swarm suite (`node --test swarm/test/*.test.mjs`) | Regression check vs `main` (`12acbd3`: 523/537 pass, 14 known host sandbox/runtime failures) | **540 / 555 pass** (same 14 host failures, 1 opt-in e2e skipped; **0 regressions**) |

### Solana Mainnet Deployment Cost Estimate (Measured via `solana rent`)

For the compiled `kiln_escrow.so` (`368,464` bytes):

- Raw binary rent-exempt minimum (`368,464 B`): `0.9491244 SOL`
- Temporary upload buffer (`368,501 B`): `0.949219675 SOL` (refunded when deploy finishes)
- Program account (`36 B`): `0.0004223 SOL`
- ProgramData account (default 2× upgrade headroom, `736,973 B`): `1.898035075 SOL` — or with `--max-len 368464` (`368,509 B`): `0.949240275 SOL`
- **Peak wallet funding required:** ~**2.85 SOL** (recommend **3.0 SOL**) with default 2× headroom, or ~**1.90 SOL** (recommend **2.0 SOL**) with `--max-len`. Steady-state locked rent is ~**1.90 SOL** (default) or ~**0.95 SOL** (`--max-len`).

---

## 7. Security Model, Limitations & Roadmap

### Trust Assumptions & Known Limitations
- **Unaudited:** Neither the Anchor program, the hand-written Solana/secp256k1 codecs, nor `KilnEscrow.sol` has undergone an external security audit.
- **Receipt Signer & Arbiter Trust:** The chain never inspects file bytes. Security relies on the designated receipt signer verifying bytes before signing, and on the arbiter resolving disputes honestly.
- **Cross-Chain Key Separation:** Solana receipts use ed25519; Ethereum receipts use secp256k1.

### Planned Roadmap (*Not Yet Built or Deployed*)
1. **Devnet Deployment & Public Rehearsal:** Deploy `kiln_escrow` (using the out-of-git production keypair `9njTAKXtVyM7Lsx48UZwJ2GcumgZ11fS3k6WagVpVjXN`) to Solana devnet once a funded devnet wallet is available.
2. **External Security Audit:** Independent audit of `kiln_escrow`, `KilnEscrow.sol`, and the transaction/receipt signing modules prior to any mainnet launch.
3. **Mainnet Launch with Multisig Authority:** Deploy with a multisig upgrade authority and freeze/govern pause and default arbiter keys.
4. **Automated Release Keeper:** Optional service to call permissionless `release` when `challenge_window > 0` expires.
5. **Cross-Chain Receipt Attestor:** Optional bridge/attestor allowing a verified Solana transfer manifest to settle EVM jobs without manual key management.
6. **KILN L1 Public SVM Network:** Transition the Agave-based KILN SVM extension from local genesis/devnet to a public validator set anchored to Solana.
