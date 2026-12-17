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
| A log across engines | `defaultToRevm`, `revmToDefault`: the RPC answers byte for byte, the state, the point reads and the raw undo records equal (the records differed by revm's no-op code re-deposit until 2026-12-17, below) |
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
| A read changing what a later block does, for the whole class (plain, estimate, fill, reverted, out of gas, CREATE, SELFDESTRUCT with value and in a constructor, precompile 0x03, an empty account with and without value, transient storage, a historical read, state and stateDiff overrides, a read then `evm_setStorageAt`, a read then `evm_revert`) | `read-purity.spec.ts` / `revm-read-purity.spec.ts`: one deterministic chain with no reads, with each shape alone, and with all, byte for byte (blocks, receipts, logs, dump, root); 10 of the 17 shapes fail on the default engine without the engine fix. Each read's outcome is pinned (`ok`, or `execution reverted` for the reverted and out-of-gas reads), so a read refused before it reaches the EVM cannot count as run. The conformance battery carries the guard too |
| Every method the node answers | `more.everyMethod`: each `case` label of `src/node.ts` (read by the spec, so a new method is reported untested) called once and reloaded; each of the 13 state cheat names leaves a record under its own name |
| The default consumer configuration | `more.bareOptions`: no stateHistory, recover mode, no blockEnv, a reload after every step |
| A change no record describes: a batch failing after a tx executed, `evm_setAccount` failing half way, `loadState` failing part way | `more.failurePaths`: each compacts instead of appending, and reloads exactly |
| A store that cannot be written | `more.storageFailure`: append and compaction both failing (the tx fails, reads resolve and do not retry, the next tx writes the base dump); the owed base dump failing at the first transaction (the same request writes one covering its block); an untagged base dump that cannot be rewritten (no record appended over it) |
| A receipt field added or keys reordered by a later release | `more.digest`: the digest is over an explicit tuple; gas, status and logs still change it |
| `computeStateRoot` toggled between runs | `more.rootToggle`, both ways |
| `dispose` then clearing the store | `more.dispose`: `dispose` waits for the compaction being written |
| Compaction stalling | `more.noStall`: txs and cheats issued without awaiting; a session ending on a cheat |
| A chain replaced (`loadState`, `evm_revert`) while another writer's cheat is chained on the old tip | `more.replacedTip`: refused (a replacing base dump starts a new chain); without the cheat, the replaced chain loads |
| Two writers on one store | `more.twoWriters`: one writer's complete chain loads exactly; a mix is refused (records are chained, since a header commits to no transactions) |
| A chain webevm 0.10.0 wrote | `legacy.currentRelease`: `test/fixtures/dump-0.10.0.json`, produced by 0.10.0's own source, written with its IndexedDB calls, loaded, round-tripped byte for byte, carried on, reloaded |
| The recovery recipe for a refused chain | `more.recovery`; and the old whole-dump adapter (`{log: false}`) reloading exactly, `more.wholeDumpAdapter` |
| stateHistory reads in the window across a reload | every diff above (point reads at every block of a 16-block window, and the undo log byte for byte) |

Found while building it: the default engine left a read's EIP-161 touched set behind (an `eth_call` on an empty account made the next transaction delete it) and its original-storage cache (the next transaction's SSTORE priced against a stale original after a historical read, an override, or a read then a cheat or a revert). Both made a replayed chain differ from the live one; the engine now resets both after a read as it did before one (`src/engine.ts`). The first version of this work tested one shape of it; the review asked for the class, which is `read-purity.spec.ts`. The two-writers test then found that records must be chained: a header commits to no transactions, so a mixed log replayed silently.

## What it costs

`persistence-cost.spec.ts` / `revm-persistence-cost.spec.ts` (helpers/persistence-cost.ts): three nodes build the same chain, one transaction per block, each carrying 1 KB of calldata that it emits as a log (about 9.3 KB of dump per block), with persistence off, with the log, and with the whole dump after every block (`createIndexedDBPersistence({log: false})`, what every block cost before). Median of the last 20 `eth_sendRawTransactionSync` calls at each height. Headless Chromium on the dev machine; 6x is DevTools CPU throttling (`PERSISTENCE_COST_THROTTLE=6`), the spike's rough phone. Run with `PERSISTENCE_COST_BLOCKS=2000` (desktop) and `=1000` (6x).

Measured after the review fixes (records chained, digest over an explicit tuple), 2026-12-15.

### Per transaction (ms), desktop

| blocks (dump) | default: none | default: log | default: whole dump | revm: none | revm: log | revm: whole dump |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 (0.9 MB) | 0.9 | 1.0 | 1.6 | 0.5 | 0.7 | 1.3 |
| 400 (3.7 MB) | 0.8 | 1.0 | 3.4 | 0.4 | 0.7 | 3.2 |
| 1000 (9.4 MB) | 0.7 | 1.0 | 11.3 | 0.4 | 0.7 | 10.8 |
| 2000 (18.7 MB) | 0.7 | 1.0 | 21.7 | 0.4 | 0.7 | 21.1 |

### Per transaction (ms), 6x throttled

| blocks (dump) | default: none | default: log | default: whole dump | revm: none | revm: log | revm: whole dump |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 (0.9 MB) | 6.3 | 6.8 | 10.7 | 2.8 | 4.5 | 7.8 |
| 400 (3.7 MB) | 4.8 | 6.7 | 22.0 | 2.6 | 4.2 | 18.8 |
| 1000 (9.4 MB) | 4.3 | 6.7 | 65.5 | 2.8 | 4.6 | 58.9 |

The log's cost does not move with the chain: its `appendLog` alone is 0.1 ms (desktop) and 1.0 to 1.5 ms (6x) at every height; the rest of its overhead (0.2 ms desktop, up to 1.2 ms at 6x) is building the record, its receipts digest and its chain digest. The whole dump grows about 1.1 ms per MB per block on desktop (2.2 ms per MB in the spike, which also counted building the dump on a slower page) and about 6.5 ms per MB at 6x.

### A compaction (ms), and the whole-dump save it replaces per block

| blocks (dump) | desktop: dump | desktop: write | desktop: whole save | 6x: dump | 6x: write | 6x: whole save |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 (0.9 MB) | 0.1 | 1.9 | 1.2 | 0.1 | 12.0 | 6.6 |
| 400 (3.7 MB) | 0.6 | 4.9 | 3.8 | 3.5 | 27.0 | 17.5 |
| 1000 (9.4 MB) | 2.3 | 11.5 | 9.7 | 21.4 | 73.9 | 60.0 |
| 2000 (18.7 MB) | 0.6 | 23.8 | 22.2 | | | |

(Default engine; revm is within noise of it, the dump being the node's.) A compaction is one whole-dump save (the structured clone and the write) plus the truncation, paid once per 256 records at most and usually when idle, off the request path: amortised, 0.05 ms a block at 9 MB on desktop and 0.4 ms at 6x for a count-triggered one.

### A reload (ms) against the length of the log it replays, same final chain

| records replayed | default, desktop (2000 blocks) | revm, desktop (2000) | default, 6x (1000) | revm, 6x (1000) |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 114 | 120 | 322 | 321 |
| 32 | 122 | 121 | 379 | 402 |
| 128 | 145 | 139 | 571 | 490 |
| 256 | 175 | 165 | 732 | 646 |
| whole chain (2000 / 1000) | 643 | 533 | 1926 | 1567 |

Replaying costs about 0.25 ms a block on desktop and 1.6 ms (default) / 1.25 ms (revm) at 6x for this block shape, recovery skipped (the record carries the sender); the base dump's `loadState` is the rest. With the default policy a reload replays at most 256 records, usually under 32.

## Out of scope, noted

- Pruning old block bodies: `work/notes/ideas/prune-old-block-bodies-behind-a-refusing-floor.md`.
- revm's undo records carried the called contract's code on every call (no value changed; the records just grew), which is why the cross-engine check first compared point reads rather than raw undo records. Fixed on 2026-12-17 (`docs/spikes/revm-history-records-carry-called-code/measurements.md`); the check now compares the records too.
