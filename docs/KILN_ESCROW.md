# KILN receipt-gated escrow for agent jobs

> **UNAUDITED.** Experimental. Local chains by default (devnet opt-in only via `KILN_ESCROW_ALLOW_DEVNET=1`). Nothing here has been deployed to devnet, testnet or mainnet, and the clients refuse mainnet RPC URLs.

A payer locks an SPL-token payment for an agent job. The worker does the job by delivering a file over the [KILN agent transfer network](KILN_AGENT_TRANSFER.md). The payment is released to the worker only after the job's designated **receipt signer** signs a receipt for the delivered transfer manifest. If no valid receipt arrives before the deadline, the payer gets the money back. If a dispute is raised before release, the job's **arbiter** resolves it to either the worker or the payer.

This branch depends on PR #8 (`feat/kiln-transfer-network`), which is merged into it locally.

## Pieces

| Piece | Path | Status |
| --- | --- | --- |
| Anchor program `kiln_escrow` | `solana/programs/kiln-escrow/src/lib.rs` | **Real.** Builds with Anchor 0.30.1 / Solana 1.18.26 (`368,464` bytes). Exercised on a local `solana-test-validator` by the e2e test. |
| Dependency-free JS client & glue (v0 + legacy) | `swarm/lib/escrow-tx.mjs`, `swarm/lib/escrow.mjs` | **Real.** Builds, signs and sends **v0 versioned** (default, with optional address lookup tables) and legacy transactions without `@solana/web3.js`; computes PDAs and ATAs; builds the Ed25519 precompile instruction; bundles `[Ed25519Verify, submit_receipt, release]` atomically when `challenge_window == 0`. |
| Shared job actions + local records | `swarm/lib/escrow-jobs.mjs` | **Real.** Records under `<stateDir>/escrow-jobs/` hold public data only. |
| CLI | `swarm.mjs job escrow ...` | **Real.** Existing `job submit` / `job list` queue commands are unchanged. |
| Daemon routes | `/v1/jobs...` (`swarm/lib/escrow-http.mjs`) | **Real.** Operator-only, same gate as `/v1/transfers`. Listed in OpenAPI, capabilities and the drift test. |
| E2E test | `swarm/test/escrow-e2e.test.mjs` | **Real**, opt-in with `KILN_ESCROW_E2E=1`. Starts its own local validator. |
| Solidity `KilnEscrow` + deploy script + off-chain glue | `contracts/KilnEscrow.sol`, `test/KilnEscrow.t.sol`, `script/DeployKilnEscrow.s.sol`, `swarm/lib/escrow-eth.mjs`, `swarm/test/escrow-eth.test.mjs` | **Real contract, off-chain secp256k1 receipt glue, and dry-run deploy script.** Foundry tests (10 KilnEscrow tests) and Node unit tests (3 tests, cross-verified with `cast wallet verify`) pass. |

## Program

Local test program id (local keypair, gitignored, not deployed anywhere): `B7SA2rcTVzLBkvxkpEDurjoikVgz59gaff5wKsR1Bzj6`.

Accounts:

- **Config** PDA `["escrow-config"]`: `admin`, `default_arbiter`, `paused` flag.
- **Job** PDA `["job", payer, job_id u64 LE]`: `payer`, `worker`, `receipt_signer`, `arbiter`, `mint`, `amount`, `deadline`, `challenge_window`, `expected_manifest`, `manifest_id`, `status`, `opened_at`, `delivered_at`.
- **Vault**: the job PDA's associated token account. Funded at `open_job` with `TransferChecked`; closed on release, refund, cancel, or dispute resolution, with rent going back to the payer.

Statuses: `open` → `accepted` → `delivered` → `released`, or `refunded` / `cancelled` / `disputed`.

| Instruction | Who signs | Effect |
| --- | --- | --- |
| `initialize` | admin | Create config (`default_arbiter = admin`). |
| `set_paused` | admin | Pause blocks `open_job`, `accept_job`, `submit_receipt`, `release`. Refunds, cancels, and dispute resolutions still work while paused so funds cannot be trapped. |
| `set_default_arbiter` | admin | Update the default arbiter used when a job omits a per-job arbiter. |
| `open_job(job_id, amount, deadline, challenge_window, expected_manifest)` | payer | Create the job and move `amount` from the payer into the vault. `expected_manifest` may be all zeros ("bind later"). `challenge_window` defaults to `0`. |
| `bind_manifest(manifest_id)` | payer | Set the expected manifest once, before the deadline, while open or accepted. |
| `accept_job` | worker | `open` → `accepted`. |
| `cancel_before_accept` | payer | Only while `open`. Requires payer signature. Returns funds to the payer. |
| `submit_receipt(manifest_id)` | anyone (fee payer) | Requires `accepted`, before the deadline, a bound manifest matching `manifest_id`, and a valid Ed25519 receipt (below). Records `delivered_at` and sets `delivered`. |
| `release` | anyone | Requires `delivered` and `now >= delivered_at + challenge_window`. Pays the vault to the worker's token account and closes the vault. |
| `refund_after_deadline` | anyone | Requires `open` or `accepted` (no receipt) and chain time ≥ deadline. Returns funds to the payer. |
| `dispute_job` | payer | Allowed while `accepted` (before settlement), or while `delivered` inside `challenge_window`. Sets `disputed` and freezes funds. |
| `resolve_dispute(pay_worker)` | arbiter | Requires `disputed`. Transfers vault to worker (`true` → `released`) or back to payer (`false` → `refunded`). Allowed while paused. |

### Design choices

1. **Atomic single-transaction settlement with permissionless `release` fallback.**
   `release` stays a separate permissionless instruction rather than being hardcoded inside `submit_receipt`, and `settleDelivery` bundles `[Ed25519Verify, submit_receipt, release]` into **one atomic v0 transaction** whenever `challenge_window == 0`. This gives zero delay and zero stranded `delivered` funds on the normal path, while preserving two important safety properties: (a) jobs with `challenge_window > 0` can enforce a post-receipt dispute window before `release` unlocks, and (b) if a worker's token account is missing when the receipt is ready, `submit_receipt` can still lock in proof of timely delivery before the deadline and anyone can call `release` once the ATA exists.
2. **Disputes without delaying honest payouts.**
   A mandatory challenge window on every job would force honest workers to wait and require a second transaction to collect funds. Instead, `challenge_window` defaults to `0`: honest direct-receiver jobs settle atomically on receipt with zero delay, while the payer can still call `dispute_job` on an `accepted` job before receipt/release if something goes wrong. High-value jobs or jobs using a third-party automated receipt signer can opt into `challenge_window > 0`, which holds the job in `delivered` for that window so the payer can dispute before `release` unlocks. In both modes, `job.arbiter` (per-job or `config.default_arbiter`) resolves `disputed` jobs to the worker or back to the payer.

### Receipt

Message (85 bytes): `"kiln-escrow/1:receipt"` (21 bytes) ‖ job pubkey (32) ‖ manifest id (32).

The receipt signer signs this with ed25519. `submit_receipt` reads the Instructions sysvar and requires an **earlier Ed25519 precompile instruction in the same transaction** that verified exactly this signer and exactly this message, with offsets pointing into the precompile instruction itself (`u16::MAX`). A receipt is bound to one job PDA, so it cannot be replayed across jobs.

### What the chain does and does not prove

- The chain proves that the designated receipt signer signed "job X delivered manifest Y" before the deadline.
- The chain **never sees file bytes**. Checking that the received bytes match the manifest happens off-chain, in `settleDelivery`: it re-hashes the received file chunk by chunk against the manifest's SHA-256 list and refuses to sign or submit anything if a chunk differs or the manifest differs from the job's expected manifest.
- Trust therefore rests on the receipt signer (typically the receiver) and, on disputed jobs, the arbiter.

## Production program ID plan

Secret deploy keypairs are **never** committed to git (`solana/.gitignore` ignores `*-keypair.json`). A dedicated production program keypair is generated outside the repository (on this host: `/workspace/kiln-escrow-deploy/kiln_escrow-prod-keypair.json`, `chmod 600`), with public program ID:

```
9njTAKXtVyM7Lsx48UZwJ2GcumgZ11fS3k6WagVpVjXN
```

To prepare a devnet or mainnet release build for that program ID:
1. Back up the keypair file in an encrypted vault / hardware-backed store (never git).
2. Update the three ID references:
   - `solana/programs/kiln-escrow/src/lib.rs`: `declare_id!("9njTAKXtVyM7Lsx48UZwJ2GcumgZ11fS3k6WagVpVjXN");`
   - `solana/Anchor.toml`: `[programs.<cluster>] kiln_escrow = "9njTAKXtVyM7Lsx48UZwJ2GcumgZ11fS3k6WagVpVjXN"`
   - `swarm/lib/escrow.mjs`: `export const PROGRAM_ID = "9njTAKXtVyM7Lsx48UZwJ2GcumgZ11fS3k6WagVpVjXN";` (or pass `--program` / `programId`).
3. Rebuild: `cd solana && RUSTUP_TOOLCHAIN=nightly-2024-11-01 anchor build`.
4. Deploy with an explicit upgrade authority (ideally a multisig):
   ```
   solana program deploy solana/target/deploy/kiln_escrow.so \
     --program-id /workspace/kiln-escrow-deploy/kiln_escrow-prod-keypair.json \
     --upgrade-authority <multisig-or-admin-pubkey> \
     --url <cluster>
   ```
5. Call `initialize` once with the admin keypair (and optionally `set_default_arbiter`).

## Security self-review findings (fixed on this branch)

- **Solana `cancel_before_accept` missing payer signer check (high):** previously reused `SettleToPayer` where `payer` was `SystemAccount` instead of `Signer`, allowing any third party to cancel an open job. Fixed by introducing `CancelBeforeAccept` with `payer: Signer<'info>` and `has_one = payer`, covered by a negative e2e test.
- **Solana `verify_receipt_precompile` early error on unrelated Ed25519 ix (low):** previously errored instead of continuing if an earlier Ed25519 instruction had `< 16` bytes; now checks `d.len() < 16 || d[0] != 1 || d[1] != 0` and continues.
- **Solana `bind_manifest` missing deadline check & zero-pubkey checks (low):** added `now < j.deadline` on `bind_manifest` and non-default pubkey checks on `worker`, `receipt_signer`, and `arbiter`.
- **Solidity fee-on-transfer draining (medium):** `_pullExact` now checks `balanceOf(this)` before and after `transferFrom` and reverts if the received delta != `amount`, covered by `test_FeeOnTransferTokenRejected`.
- **Solidity parity fixes (medium):** added `worker != msg.sender` check in `openJob`, required `expectedManifest != bytes32(0)` in `submitReceipt` (matching Solana `ManifestNotBound`), and added `block.timestamp < j.deadline` in `bindManifest`.

## EVM counterpart (`KilnEscrow.sol`)

`contracts/KilnEscrow.sol` mirrors the full lifecycle (including `challengeWindow`, `submitReceiptAndRelease`, `disputeJob`, and `resolveDispute`) for an ERC-20 token.

**Difference, stated plainly:** the EVM has no ed25519 precompile, so this contract cannot verify a Solana-format ed25519 receipt. It verifies a **secp256k1** signature with `ecrecover` over `keccak256("kiln-escrow/1:receipt" ‖ chainId ‖ address(this) ‖ jobId ‖ manifestId)` with the EIP-191 prefix, and rejects malleable (high-S) signatures.

- **Off-chain glue:** `swarm/lib/escrow-eth.mjs` re-verifies a delivered transfer file against its manifest (`verifyDelivery`), signs the exact EIP-191 digest with dependency-free RFC 6979 secp256k1 (low-S), and returns ABI calldata for `submitReceiptAndRelease` or `submitReceipt`. Tested in `swarm/test/escrow-eth.test.mjs` and cross-verified with Foundry `cast wallet verify`.
- **Deploy script (dry-run, refuses mainnet):** `script/DeployKilnEscrow.s.sol` simulates deployment via `forge script script/DeployKilnEscrow.s.sol:DeployKilnEscrow` without broadcasting and reverts if `block.chainid == 1`.

## CLI & daemon routes

```
node swarm/swarm.mjs job escrow init|open|bind|accept|settle|release|refund|cancel|dispute|resolve|show|list|pause|unpause
```

Daemon routes (operator-only): `POST /v1/jobs`, `GET /v1/jobs`, `GET /v1/jobs/{id}`, `POST /v1/jobs/{id}/{bind|accept|settle|release|refund|cancel|dispute|resolve}`, `POST /v1/jobs/admin/{init|pause}`.

## Open risks

- **Unaudited.** No external audit of the Anchor program, hand-written v0/legacy transaction codec, secp256k1 signer, or Solidity contract.
- **Trust assumptions.** The chain never sees file bytes; trust rests on the receipt signer and, on disputed jobs, the arbiter.
- **No automatic keeper.** If a job uses `challenge_window > 0`, someone must call permissionless `release` after the window expires.
- **Cross-chain receipt keys differ.** Solana receipts use ed25519; EVM receipts use secp256k1.
- **Mainnet deploy not executed.** Requires funded deploy wallet (~2.85 SOL peak with 2x upgrade headroom, or ~1.90 SOL with `--max-len`) and an audit before production use.
