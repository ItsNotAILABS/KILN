# KILN receipt-gated escrow for agent jobs

> **UNAUDITED.** Experimental. Local chains only (localhost validator / local Anvil). Nothing here has been deployed to devnet, testnet or mainnet, and the clients refuse non-local Solana RPC URLs.

A payer locks an SPL-token payment for an agent job. The worker does the job by delivering a file over the [KILN agent transfer network](KILN_AGENT_TRANSFER.md). The payment is released to the worker only after the job's designated **receipt signer** signs a receipt for the delivered transfer manifest. If no valid receipt arrives before the deadline, the payer gets the money back.

This branch depends on PR #8 (`feat/kiln-transfer-network`), which is merged into it locally.

## Pieces

| Piece | Path | Status |
| --- | --- | --- |
| Anchor program `kiln_escrow` | `solana/programs/kiln-escrow/src/lib.rs` | **Real.** Builds with Anchor 0.30.1 / Solana 1.18.26. Exercised on a local `solana-test-validator` by the e2e test. |
| Dependency-free JS client and glue | `swarm/lib/escrow-tx.mjs`, `swarm/lib/escrow.mjs` | **Real.** Builds, signs and sends legacy transactions without `@solana/web3.js`; computes PDAs and ATAs; builds the Ed25519 precompile instruction. |
| Shared job actions + local records | `swarm/lib/escrow-jobs.mjs` | **Real.** Records under `<stateDir>/escrow-jobs/` hold public data only. |
| CLI | `swarm.mjs job escrow ...` | **Real.** The existing `job submit` / `job list` queue commands are unchanged. |
| Daemon routes | `/v1/jobs...` (`swarm/lib/escrow-http.mjs`) | **Real.** Operator-only, same gate as `/v1/transfers`. Listed in OpenAPI, capabilities and the drift test. |
| E2E test | `swarm/test/escrow-e2e.test.mjs` | **Real**, opt-in with `KILN_ESCROW_E2E=1`. Starts its own local validator. |
| Solidity `KilnEscrow` | `contracts/KilnEscrow.sol`, `test/KilnEscrow.t.sol` | **Real contract with different receipt crypto** (see below). Foundry tests pass. No JS/CLI glue talks to it yet. |

## Program

Program id (local test keypair, gitignored, not deployed anywhere): `B7SA2rcTVzLBkvxkpEDurjoikVgz59gaff5wKsR1Bzj6`.

Accounts:

- **Config** PDA `["escrow-config"]`: admin, paused flag.
- **Job** PDA `["job", payer, job_id u64 LE]`: payer, worker, receipt signer, mint, amount, deadline, expected manifest id, delivered manifest id, status.
- **Vault**: the job PDA's associated token account. Funded at `open_job` with `TransferChecked`; closed on release, refund or cancel, with the rent going back to the payer.

Statuses: `open` → `accepted` → `delivered` → `released`, or `refunded` / `cancelled`.

| Instruction | Who signs | Effect |
| --- | --- | --- |
| `initialize` | admin | Create config. |
| `set_paused` | admin | Pause blocks `open_job`, `accept_job`, `submit_receipt`, `release`. Refunds and cancels still work while paused, so funds cannot be trapped. |
| `open_job(job_id, amount, deadline, expected_manifest)` | payer | Create the job and move `amount` from the payer into the vault. `expected_manifest` may be all zeros ("bind later"). |
| `bind_manifest(manifest_id)` | payer | Set the expected manifest once, while open or accepted. |
| `accept_job` | worker | `open` → `accepted`. |
| `cancel_before_accept` | payer | Only while `open`. Returns funds to the payer. |
| `submit_receipt(manifest_id)` | anyone (fee payer) | Requires `accepted`, before the deadline, a manifest matching the expected one (if bound), and a valid Ed25519 receipt (below). → `delivered`. |
| `release` | anyone | Requires `delivered`. Pays the vault to the worker's token account. |
| `refund_after_deadline` | anyone | Requires `open` or `accepted` (no receipt) and chain time ≥ deadline. Returns funds to the payer. |

### Receipt

Message (85 bytes): `"kiln-escrow/1:receipt"` (21 bytes) ‖ job pubkey (32) ‖ manifest id (32).

The receipt signer signs this with ed25519. `submit_receipt` does not verify the signature itself. It reads the Instructions sysvar and requires an **earlier Ed25519 precompile instruction in the same transaction** that verified exactly this signer and exactly this message, with the offsets pointing into the precompile instruction itself. A receipt is bound to one job, so it cannot be replayed for another job.

### What the chain does and does not prove

- The chain proves that the designated receipt signer signed "job X delivered manifest Y" before the deadline.
- The chain **never sees file bytes**. Checking that the received bytes match the manifest happens off-chain, in `settleDelivery`: it re-hashes the received file chunk by chunk against the manifest's SHA-256 list and refuses to sign or submit anything if a chunk differs or the manifest differs from the job's expected manifest.
- Trust therefore rests on the receipt signer (typically the receiver of the transfer). A dishonest receipt signer can attest a delivery that did not happen. Disputes and multi-party attestation are not implemented.

## Off-chain flow

1. Payer: `job escrow open` (funds the vault; optionally `--manifest-id` / `--manifest`).
2. If the manifest was not known at open: `job escrow bind <id> --manifest <manifest.json>`.
3. Worker: `job escrow accept <id>`.
4. Worker sends the file with `swarm.mjs send`; the receiver keeps the received file and the manifest.
5. `job escrow settle <id> --manifest <manifest.json> --file <received> --receipt-signer-keypair <file>`: verifies the file, signs the receipt, sends `submit_receipt` (with the precompile instruction) and then `release`. If verification fails it exits 3 and submits nothing.
6. If the deadline passes without a receipt: `job escrow refund <id>`. Before the worker accepts: `job escrow cancel <id>`.

### CLI

```
node swarm/swarm.mjs job escrow init    --rpc http://127.0.0.1:8899 --admin-keypair admin.json
node swarm/swarm.mjs job escrow open    --rpc http://127.0.0.1:8899 --payer-keypair payer.json \
     --worker <pubkey> --receipt-signer <pubkey> --mint <mint> --amount 5000000 --deadline-in 3600
node swarm/swarm.mjs job escrow bind    <id> --manifest manifest.json --payer-keypair payer.json
node swarm/swarm.mjs job escrow accept  <id> --worker-keypair worker.json
node swarm/swarm.mjs job escrow settle  <id> --manifest manifest.json --file received.bin \
     --receipt-signer-keypair receiver.json --fee-payer-keypair payer.json [--no-release]
node swarm/swarm.mjs job escrow release <id>
node swarm/swarm.mjs job escrow refund  <id>
node swarm/swarm.mjs job escrow cancel  <id> --payer-keypair payer.json
node swarm/swarm.mjs job escrow show    <id>
node swarm/swarm.mjs job escrow list
node swarm/swarm.mjs job escrow pause | unpause --admin-keypair admin.json
```

`--rpc` defaults to `KILN_ESCROW_RPC_URL`, then `http://127.0.0.1:8899`. Only `http://127.0.0.1:<port>` / `http://localhost:<port>` are accepted. Without `--*-keypair`, the state dir's transfer identity is used.

### Daemon routes (operator-only)

| Route | Action |
| --- | --- |
| `POST /v1/jobs` | Open and fund a job (body: `worker`, `mint`, `amount`, optional `receiptSigner`, `deadlineIn`, `manifestId`, `payerKeypair`, `rpc`, `programId`). |
| `GET /v1/jobs` | List job records. |
| `GET /v1/jobs/{id}` | Record plus fresh on-chain state. |
| `POST /v1/jobs/{id}/{action}` | `bind`, `accept`, `settle`, `release`, `refund`, `cancel`. A `settle` whose delivery fails verification returns 422 and submits nothing. |
| `POST /v1/jobs/admin/{action}` | `init`, `pause` (`paused: false` unpauses). |

Keypair paths in request bodies are read on the daemon host, the same pattern the transfer routes already use.

## EVM counterpart

`contracts/KilnEscrow.sol` mirrors the job lifecycle for an ERC-20: open, bind, accept, submit receipt, release, refund after deadline, cancel before accept, pause.

**Difference, stated plainly:** the EVM has no ed25519 precompile, so this contract cannot verify a Solana-format ed25519 receipt. It verifies a **secp256k1** signature with `ecrecover` over `keccak256("kiln-escrow/1:receipt" ‖ chainId ‖ address(this) ‖ jobId ‖ manifestId)` with the EIP-191 prefix, and rejects malleable signatures. The receipt signer for the EVM contract must be an EVM key (or an attestor that re-signs). Solana transfer identities cannot sign for it. The contract is tested with Foundry (`forge test`) against a mock token; no off-chain glue or deployment script exists for it.

## Build and test

```
cd solana && RUSTUP_TOOLCHAIN=nightly-2024-11-01 anchor build   # .so + IDL; nightly is only needed for the IDL
cd .. && KILN_ESCROW_E2E=1 node --test swarm/test/escrow-e2e.test.mjs
forge test
```

The e2e test needs `solana-test-validator`, `solana-keygen`, `spl-token` and the built `.so`. It starts its own validator on 127.0.0.1:19990 and covers: happy path with a real loopback transfer, tampered file (no receipt, no release), wrong manifest, wrong receipt signer, release before receipt, expired deadline refund (and late receipt refused), cancel before accept, pause, and the CLI path. It prints an `ESCROW_E2E_EVIDENCE` line with the transaction signatures. Without `KILN_ESCROW_E2E=1` it is skipped, so the normal swarm suite does not need Solana tooling.

## Open risks

- Unaudited. No formal review of the program, the hand-written transaction codec, or the Solidity.
- Receipt-signer trust model (above). No dispute process.
- A job that is `delivered` but never released stays in the vault until someone calls `release`; release is permissionless, but nothing calls it automatically.
- The program id is a local test key. A real deployment needs a managed upgrade authority and a new id.
- Legacy transactions only; no versioned transactions or address lookup tables.
- EVM receipts use secp256k1, so the two chains do not share receipt signers.
