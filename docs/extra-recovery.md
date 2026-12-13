# Extra rewards: offline forward replacement

This command rehearses ENG-2352 without changing the checkout's `data/`, contacting a publisher, refreshing caches or signing. It creates an unsigned forward commit in a **separate bare repository with no remote**. It never makes that commit production-ready or issues a Watchdog receipt.

The accounting parent is `afbefc7285b102ce2459ba807d164e84e01034a0`. The rejected `972469bb0438177360ca2b949ebc883ed9454b8f` remains in Git history and its files remain available for audit, but its distribution and breakdown entries are excluded from active accounting. Both commits must exist locally. The Git parent is the checkout's committed `HEAD`, so intervening code-only commits survive. Any intervening commit touching `data/`, even a subsequently reverted change, stops capture for reconciliation.

## Capture once, replay without a network

Use an isolated checkout with full Git history, committed reviewed sources, Node 22.22.2 and the checked-in lockfile. Ensure `/.amp/in/` is in the repository-local Git exclude file before starting. Do not use `make`, `distribution`, `refresh-cache` or `src/main.ts` for this procedure. The ordinary workflow can update dependencies and commit data to `main`.

```sh
npx --yes pnpm@9.12.3 install --ignore-workspace --frozen-lockfile --ignore-scripts
pnpm test:extra-recovery

# Historical December reproduction. Both blocks have already been finalized.
pnpm recover:extra record .amp/in/capture \
  26622560 0x0d49b5513f50b78fe807f71926afb0e992c6bab4c864db8ed6b5c4fb51211cd8 \
  26623240 0x331ff00eb32ff660024747cbdfec82043e2a8bc0cbe97d2bdac9fb5e792c73b0

# A separate output directory, using the exact captured inputs and sources.
pnpm recover:extra replay .amp/in/capture .amp/in/replay

# macOS: additionally deny network access at the OS boundary.
sandbox-exec -p '(version 1) (allow default) (deny network*)' \
  node --import tsx src/recovery/extra.ts replay .amp/in/capture .amp/in/replay-no-network
```

`record` makes only read requests to the Tenderly Ethereum archive, the three Stake DAO strategy JSON endpoints and the lending market GraphQL query. It records their responses. Explorer requests are served from fixed-block RPC logs, not an Etherscan key. Every `latest` chain read and the campaign-adjustment clock use the requested cutoff. The second block is the conditional next-round cutoff.

`replay` has no network fallback. Missing responses, changed hashes, source/config/lockfile drift and a different Node version stop it. It also blocks Node sockets. Each successful replay compares all generated file hashes, both Git trees and both commit IDs against capture. Use a new output directory for every invocation; an existing destination is refused.

No caller credentials or `.env` file are copied to the worker. The historical holder hint for vault `0xc26B3B2d60985606da7381826AC7da9F5382c176` comes from the rejected snapshot only because it is absent in the published one. These are discovery addresses, never opening balances or accounting cursors. The producer reads historical balances and checks supply.

## The outputs distinguish recovery from future continuity

- `manifest.json` pins the Git base, two blocks, sources, Node version, response hashes, accounting results, file hashes, commits and bundle digest.
- `candidate/data/` starts from **all published accounting state**: cumulative tree, incentives, debt, distribution index and earned/claimed breakdown history. It runs the existing incentive import, TWAB, FiRM/Morpho expansion, Merkle, claim simulations and incremental breakdown, with no cache refresh.
- `next/data/` runs those same steps from the candidate. **Only the distributor's `root()` read is modeled as adopted.** This is conditional continuity, not proof of publication. It does not add funds, permissions or claims. Every next window must start at the candidate's cursor; completed campaigns must not appear again.
- `candidate.log` and `next.log` retain generation, solvency and individual claim simulation outcomes. Claim simulations use the producer's existing proposed-root override; they are not broadcasts.
- `forward.git` contains `candidate` and `next` branches. `forward.bundle` contains both and requires the manifest's Git base as its prerequisite. Do not publish the `next` branch. The bare repository borrows historical objects from this checkout; the bundle is portable to a repository containing the prerequisite.

The independent file reconciliation checks window coverage, integer pots and conservation, published and pending claim floors, exact cumulative amounts, debt redirects and remaining debt, tree proofs, historical breakdown prefixes and one new earned window. Unexpected recovery rows or missing campaign windows stop export. The single-window replacement may distribute rounding differently from splitting at the rejected round; it must still preserve every pending claim.

## Independent verification remains required

The manifest proves reproducibility of captured inputs, not their truth or freshness. Keep its digest outside the capture folder. Run the reviewed Watchdog build against the resulting immutable commit using two independent archives; pass `SUPERSEDES=972469bb0438177360ca2b949ebc883ed9454b8f` for the replacement verification. Do not treat `OFFLINE_REHEARSAL_MATCH`, an archival match, or the locally modeled next root as a submission approval.

Watchdog's weekly resolver selects the latest commit touching `data/last_merkle.json`, not the branch head. Code-only commits before or after a tree-writing commit do not become rounds. The merged dispatch resolver requires that **exact reviewed replacement data commit** in `ENG_2352_REPLACEMENT_SHA`; passing a code-only descendant as the candidate is rejected. Keep the pin for later replay across the rejected revision. A different commit containing identical payout data needs a new pin and proof.

The required order is: approve and merge the code-only tooling separately; capture from that reviewed Git head while it still has the rejected accounting; review the exported replacement data commit; obtain the rollout owner's approval and verification for that exact commit. The tooling does not merge or publish either branch. Refresh after any transplant, rebase, intervening data commit or expired observation. Never pin a rehearsal SHA. A later ordinary successor is verified against the replacement's accounting, with the replacement pin retained so historical replay skips the rejected round only.

## Refresh these at cutover, under separate approvals

1. Reconcile live root and publication receipts on two providers, canonical/finalized blocks, in-flight publishers, signer balance, finalized/latest/pending nonces and private/offline signatures. An unchanged public root does not exclude a signed pending transaction.
2. Recheck Toolkit main and tree history. Regenerate from the published snapshot at fresh fixed blocks with freshly captured strategy/lending discovery, campaigns, holders, transfers, claimed amounts and funding. Review rounding, debt, pending claims and the exact forward data commit again. Start capture from the reviewed code-only head; it is preserved automatically. Compare the installed dependencies with the lockfile: ordinary workflow dependency updates are outside this frozen rehearsal's coverage.
3. Have the rollout owner verify the compatible Watchdog/Guard/Orchestrator production releases, replacement/release pins, read access, journal provisioning and seed, actual pollers and persisted exact-run inputs. This command does none of those operations.
4. Obtain fresh Watchdog verification and the Guard test-mode simulation. Observation freshness is 900 seconds; candidate cutoff freshness is 24 hours. Separate approval is required before any production publication.
5. After approved publication, verify confirmations, receipt and active root, user-facing proofs/breakdown, then run a real ordinary successor from the adopted cursors. The offline continuity rehearsal does not replace that check.

Related to [ENG-2352](https://linear.app/stake-dao/issue/ENG-2352). The coordinating owner controls rollout readiness and approval.
