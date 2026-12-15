# Persistence log: what could break, the tests that would see it, and what it costs

The decision is ADR 0019 (`docs/adr/0019-persistence-is-a-log-of-blocks-over-a-base-dump.md`). This folder records the list of failure modes drawn up before the code was written, the test that covers each, and the measurements.

## What could break, and the test that sees it

All in real Chromium (and WebKit, which the suite also runs), on both engines where the engine executes anything. "Diff" means: a node A built a chain, a fresh node B loaded A's storage, and the two FINGERPRINTS (every block with full transactions, every receipt and transaction by hash, `eth_getLogs` from 0, the whole `dumpState` byte for byte including the stateHistory undo log, point reads at every block of the history window for every account, the state root) are compared; the first difference is reported as a path.

| What could break | Test |
| --- | --- |
| A kind of record lost or replayed wrong: tx blocks, a contract creation, logs, a reverted tx (status 0), a value transfer, empty blocks from `mine()`, `evm_mine`, `anvil_mine [n, interval]`, `evm_mine [{timestamp, blocks}]`, each time cheat (`evm_setNextBlockTimestamp`, `evm_increaseTime`, the interval set and removed), each state cheat under its aliases (`evm_setBalance`, `hardhat_setNonce`, `anvil_setCode`, `evm_setStorageAt` on a contract the next block reads, `evm_setAccount`), a trusted-sender tx whose signer is not its sender, an `eth_sendRawTransaction` that is not sync, `evm_snapshot` / `evm_revert`, cheats after the head with no block after them | `persistence-log.spec.ts` / `revm-persistence-log.spec.ts`, `perStep`: a reload after EVERY step of that scenario, diffed |
| The whole log replayed from the genesis base dump; the replayed head not a valid parent | `wholeReplay`: no compaction, every record replayed, then the same raw tx mined on both at the same timestamp must give the same block |
| State roots | `computeStateRootDiff` (roots in the fingerprint, compaction every 3 records) |
| The real IndexedDB adapter, its idle compaction and its default policy | `indexedDB` |
| Manual mining (several txs per block, one left pending), interval mining, `node.loadState` | `manualMining`, `intervalMining`, `loadState` |
| A real reload with nothing of the first page left | `persistence-log-reload.spec.ts` / `revm-…`: the whole scenario, page reloaded, fingerprints equal; once with the default policy, once with a log of every record since genesis |
| A crash mid-append (a block's record, a cheat's record) | `crashes.midAppend`, `crashes.midAppendCheat`: the adapter dies inside the append; the request never resolved; the reload equals the chain before it |
| A crash that keeps only a prefix of a batch | `crashes.suffix`: `anvil_mine` of 4 blocks, 2 records land; the reload is the chain with those 2 (same hashes) and mines on |
| A crash after the append, before the compaction the policy queued | `crashes.beforeCompaction` (the policy was due; the tab dies as the append lands) |
| A crash mid-compaction | `crashes.midCompaction`: the base dump never lands; old base dump plus the whole log |
| A crash after the base dump, before the truncation | `crashes.beforeTruncate`: covered records left in the store are skipped |
| A crash during a compaction that replaces the chain (a revert) | `crashes.replacingCompaction`: the revert never resolved; the reload is the chain before it |
| An append that fails (a full disk) with the tab alive | `crashes.appendRejected`: the request rejects, the next request (a read) writes a base dump before resolving, the reload equals the node |
| A replay into a different chain: a wrong timestamp, parent, sender, receipts digest, state root, a dropped transaction (the header has no transactions root, so the hash would not see it), altered raw bytes, an unknown format, a missing record, records with no base dump, an unknown cheat | `refusals`: each refused by `createNode` with the refusal, the store byte for byte unchanged; the untampered log still loads |
| A log written by an engine that executes differently | `revm-persistence-log.spec.ts`, `differentExecution`: revm reporting one more gas per transaction is refused ("different receipts") |
| A log across engines | `defaultToRevm`, `revmToDefault`: the RPC answers byte for byte, the state and the point reads equal (the raw undo records differ by revm's known no-op code re-deposit, below) |
| A chain saved by the current release (0.10.0) | `legacy.currentRelease`: a record written with that release's exact IndexedDB calls loads, carries on as a log, reloads, and is rewritten tagged |
| An adapter a consumer wrote for `load` / `save`; `createMemoryPersistence` | `legacy.consumerAdapter` (one save per block, as before), `legacy.memoryPersistence` |
| The IndexedDB adapter's own `save` (a consumer resets a chain with it), its `load` | `legacy.saveThenLog`, `legacy.loadMethod` (refuses with a log tail, reads a whole chain) |
| Another chain id, another hardfork | `legacy.chainIdMismatch` (a fresh genesis, as before), `legacy.hardforkMismatch` (refused naming the option, store untouched) |
| The Worker path, with the database name crossing as a string | `persistence-log-worker.spec.ts`: a consumer's worker module built on `createNodeWorkerApi`; after the worker is terminated, a new worker and a main-thread node serve the same chain |
| Requests during an append (ADR 0012) | `concurrency.duringAppend`: with the append held, a read and a tx issued after it settle in order only once it lands; the read sees the first tx |
| Requests during a compaction | `concurrency.duringCompaction`: with the base dump write held, three txs resolve, their records land behind it, no second compaction starts |
| The compaction policy | `policy.byCount`, `policy.deferredOverCheats` (no compaction between a cheat and the next block), `policy.whenIdle` (not below `minRecords`, once at it, none after `dispose`) |
| A replay delivering console-log entries again | `console-log-node.spec.ts` / `revm-…`, `reload.replayedEntries` |
| A read changing what a later block does (a replay runs no reads) | `readLeak`: an `eth_call` on an empty account, then a tx; the account survives and the reload diff is empty |
| stateHistory reads in the window across a reload | every diff above (point reads at every block of a 16-block window, and the undo log byte for byte) |

Found while building it: the default engine left a read's EIP-161 touched set behind, so an `eth_call` on an empty account made the next transaction delete it (state and root changed by a read), and a read also changed the ORDER in which the next block recorded its undo-log keys. Both made a replayed chain differ from the live one; the engine now cleans its journal after a read as it did before one (`src/engine.ts`, `readLeak`).

## What it costs

`persistence-cost.spec.ts` / `revm-persistence-cost.spec.ts` (helpers/persistence-cost.ts): three nodes build the same chain, one transaction per block, each carrying 1 KB of calldata that it emits as a log (about 9.3 KB of dump per block), with persistence off, with the log, and with the whole dump after every block (`createIndexedDBPersistence({log: false})`, what every block cost before). Median of the last 20 `eth_sendRawTransactionSync` calls at each height. Headless Chromium on the dev machine; 6x is DevTools CPU throttling (`PERSISTENCE_COST_THROTTLE=6`), the spike's rough phone. Run with `PERSISTENCE_COST_BLOCKS=2000` (desktop) and `=1000` (6x).

### Per transaction (ms), desktop

| blocks (dump) | default: none | default: log | default: whole dump | revm: none | revm: log | revm: whole dump |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 (0.9 MB) | 1.0 | 1.0 | 1.6 | 0.4 | 0.6 | 1.3 |
| 400 (3.7 MB) | 0.8 | 1.0 | 3.5 | 0.4 | 0.6 | 3.1 |
| 1000 (9.4 MB) | 0.7 | 0.9 | 9.9 | 0.4 | 0.6 | 9.2 |
| 2000 (18.7 MB) | 0.7 | 0.9 | 21.8 | 0.4 | 0.6 | 20.9 |

### Per transaction (ms), 6x throttled

| blocks (dump) | default: none | default: log | default: whole dump | revm: none | revm: log | revm: whole dump |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 (0.9 MB) | 6.1 | 6.7 | 11.1 | 2.8 | 4.4 | 8.4 |
| 400 (3.7 MB) | 4.7 | 7.0 | 21.7 | 2.7 | 4.0 | 19.3 |
| 1000 (9.4 MB) | 4.3 | 6.5 | 72.6 | 2.6 | 3.9 | 59.9 |

The log's cost does not move with the chain: its `appendLog` alone is 0.1 ms (desktop) and 0.8 to 1.4 ms (6x) at every height; the rest of its overhead (0.2 ms desktop, 1.3 to 2.2 ms at 6x) is building the record, mostly the receipts digest. The whole dump grows about 1.1 ms per MB per block on desktop (2.2 ms per MB in the spike, which also counted building the dump on a slower page) and about 7 ms per MB at 6x.

### A compaction (ms), and the whole-dump save it replaces per block

| blocks (dump) | desktop: dump | desktop: write | desktop: whole save | 6x: dump | 6x: write | 6x: whole save |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 (0.9 MB) | 0.1 | 1.8 | 1.0 | 0.6 | 10.5 | 6.1 |
| 400 (3.7 MB) | 0.6 | 4.9 | 3.7 | 4.6 | 27.4 | 21.5 |
| 1000 (9.4 MB) | 2.3 | 11.6 | 9.3 | 20.6 | 77.0 | 61.1 |
| 2000 (18.7 MB) | 0.6 | 24.5 | 21.0 | | | |

A compaction is one whole-dump save (the structured clone and the write) plus the truncation, paid once per 256 records at most and usually when idle, off the request path: amortised, 0.05 ms a block at 9 MB on desktop and 0.4 ms at 6x for a count-triggered one.

### A reload (ms) against the length of the log it replays, same final chain

| records replayed | default, desktop (2000 blocks) | revm, desktop (2000) | default, 6x (1000) | revm, 6x (1000) |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 133 | 129 | 348 | 322 |
| 32 | 119 | 120 | 388 | 356 |
| 128 | 137 | 133 | 481 | 438 |
| 256 | 166 | 151 | 689 | 551 |
| whole chain (2000 / 1000) | 529 | 425 | 1642 | 1244 |

Replaying costs about 0.2 ms a block on desktop and 1.3 ms (default) / 0.9 ms (revm) at 6x for this block shape, recovery skipped (the record carries the sender); the base dump's `loadState` is the rest. With the default policy a reload replays at most 256 records, usually under 32.

## Out of scope, noted

- Pruning old block bodies: `work/notes/ideas/prune-old-block-bodies-behind-a-refusing-floor.md`.
- revm's undo records carry the called contract's code on every call (no value changes; the records just grow): `work/notes/observations/revms-commit-re-deposits-the-callees-code-on-every-call.md`, now with its stateHistory cost; it is why the cross-engine check compares point reads rather than raw undo records.
