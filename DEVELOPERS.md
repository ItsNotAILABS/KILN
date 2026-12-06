# KILN for developers

This repository is the ownership layer. The HTTP forge, the seats, the marketplace, and Coffer live in [kiln-workspace](https://github.com/ItsNotAILABS/kiln-workspace). Read that repo's `DEVELOPERS.md` before you call `/api/kiln/loop`. Do not fork a third Kiln.

## What is in this tree

| Path | What it is |
|---|---|
| `contracts/KilnOwnershipRegistry.sol` | Anchors a Git commit or tree, records a license, scopes an agent, transfers a project in two steps |
| `test/KilnOwnershipRegistry.t.sol` | Foundry tests for that registry |
| `script/DeployKilnOwnershipRegistry.s.sol` | Deploy script. A dedicated key. Explicit network approval |
| `docs/KILN_L1_OWNERSHIP.md` | Account, commit anchoring, license, agent capability, receipt |
| `docs/KILN_ACCOUNT_FLOW.md` | Account and signing |
| `docs/KILN_VIRTUAL_COMPUTERS.md` | A machine per agent |
| `docs/KILN_AGENT_TRANSFER.md` | Agent-to-agent transfer, erasure-coded stripes, ed25519 manifest |
| `docs/KILN_SOVEREIGN_NETWORK.md` | Validator roadmap. Not a claim that this repo is a public chain |
| `swarm/` | The runtime that remembers: signed memory chain, doctor, recall |
| `verification/index.html` | Public project verifier |
| `MEMORY.md` | Read this before you write |

## Build the registry

```bash
forge install foundry-rs/forge-std --no-commit
forge test
```

The contract is an initial surface. It needs chain-specific tests and an independent audit before anyone calls it production.

## Memory

`refs/kiln/memory` is a per-repo chain. Events are Ed25519-signed over a hash. A tampered event fails against any other copy. Unsigned history stays readable and is labeled unsigned. Consolidation proposes facts. Only ratification writes them. Promote to GitHub replays the chain and skips a diverged remote out loud.

## What this repository does not do

It does not open a seat. It does not serve `/api/kiln/loop`. It does not hold a Coffer key. Those are the app. A division of the app opens a branch and a pull request into `kiln-workspace`. This repository stays the registry.
