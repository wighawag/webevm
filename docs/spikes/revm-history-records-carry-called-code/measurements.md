# What a called contract's code cost in every `stateHistory` record, on revm

The bug, its cause, the fix and the numbers before and after. Scripts: [`measure-history-size.mjs`](./measure-history-size.mjs) (self-contained, exits non-zero while the bug is present) and [`hidden-fleets-repro.mjs`](./hidden-fleets-repro.mjs) (conquest's repro on its real game contract). Every number below is a figure one of them printed. Node v24.19.0, revm-wasm 0.6.0, "before" is `6721f70` (webevm 0.11.1), "after" is that commit plus the fix. Sizes are `JSON.stringify(...).length` of what `dumpState()` returns, which is what IndexedDB persistence and a persistence log's base dump store.

## The bug

Reported by conquest's spike 8 (`conquest-bootstrap-spikes`, branch `spike/embedded-table` at `79c1fa8`, `spikes/8-embedded-table/FINDINGS.md`): on the revm engine a block's undo record carried the whole code of every contract the block called, 43 KB per block for its game, 2.7 MB over a 64-block window, in memory and in every dump. The default engine's records carried none. No answer was wrong: the entry said "the code before this block was X" for code that was still X.

## The cause, in webevm

revm keeps code by HASH. Its commit hands the host `setCode(codeHash, code)` for every touched account whose code it holds, which includes every contract a transaction merely called (revm-wasm's `commit_account`, `crates/core/src/lib.rs`): under a hash, storing the same bytes again is nothing, and revm-wasm documents the callback as "store code under its hash".

webevm keeps code by ADDRESS, and `setAccount` in `packages/webevm/src/revm-state-store.ts` turned every such deposit into `setCodeAt(address, code)`. A code write is an event here: `OverlayStorageStateManager.setCodeAt` records the prior for the block's change set (`recordCodePrior`), and with `stateHistory` that change set is sealed as the block's undo record. So the translation from "deposit under a hash" to "write at an address" is where a no-op became 24 KB per block. The note `revms-commit-re-deposits-the-callees-code-on-every-call.md` saw the redundant write on 2026-08-11 and judged it free, which it was until `stateHistory` gave code writes a cost.

## The fix

`setAccount` writes the pending code only when the commit CHANGES the account's code: the account was absent, its code hash differs from the one it had, or the node holds no code at that address. A contract that is merely called keeps its hash, so nothing is written and nothing is recorded. `setCode` also keeps the array already indexed under a hash instead of replacing it with revm's fresh copy, so a called contract's code is still held once, not twice.

For transfers, creations and calls the undo records of the two engines are now the same, key for key and byte for byte (the engines write a block's keys in different orders, so the comparison sorts keys). `test/helpers/persistence-log-engines.ts` asserts it for its scenario: its cross-engine comparison used to leave the raw undo log out and now includes it. Two differences are left, both under EIP-7702 and both checked with type-4 transactions on both engines. `@ethereumjs/vm` writes a designator again when an authorization names the target the authority already has, so the default engine's record carries those 23 bytes as an unchanged code entry and revm's does not (no read differs). And when a delegation is cleared, the default engine records the designator as the prior while revm writes no code at all, which is a defect of revm's store that this fix neither causes nor repairs: `work/notes/observations/2026-12-17-revm-a-cleared-eip-7702-delegation-leaves-the-designator-in-the-code-map.md`.

## Before and after

### A synthetic contract at the EIP-170 ceiling (`measure-history-size.mjs`)

24,576 bytes of runtime code whose only path is `slot0 += 1`, called once per block for 70 blocks, `stateHistory: {blocks: 64}`.

| | default engine | revm, before | revm, after |
| --- | --- | --- | --- |
| one call-only block's record | 685 B | 49,886 B | 685 B |
| code entries in that record | 0 | 1 | 0 |
| the history, 64 records | 43,903 B | 3,192,767 B | 43,903 B |
| the whole dump, 70 call blocks | 397,392 B | 3,546,256 B | 397,392 B |
| the whole dump, 3 call blocks | 163,257 B | 310,860 B | 163,257 B |

### conquest's game contract (`hidden-fleets-repro.mjs`)

`HiddenFleetsTable`, 21,111 bytes of runtime code, `touch(i)` once per block for 70 blocks, `stateHistory: {blocks: 64}`. This is the spike's own repro, with the window filled.

| | default engine | revm, before | revm, after |
| --- | --- | --- | --- |
| one call-only block's record | 793 B | 43,064 B | 793 B |
| the history, 64 records | 50,815 B | 2,756,159 B | 50,815 B |
| the whole dump, 70 call blocks | 408,473 B | 3,113,817 B | 408,473 B |
| the whole dump, 3 call blocks | 149,820 B | 276,633 B | 149,820 B |

The spike's figures (43 KB per block, 2.7 MB more from block 64 on) are the "before" column. After the fix a record weighs what the block changed, on both engines: 2.7 MB less in every dump of a node with a full 64-block window, and as much less held in memory.

## What the history still answers

Nothing was removed that a read used: the dropped entries restored code to the value it already had. The state-history, historical-call, snapshot, persistence and persistence-log suites pass unchanged on both engines, and `calledCode` in `test/helpers/state-history.ts` reads the called contract's storage at each block and its code at a past block after the fix.

## Left where it is: revm-wasm still sends the callback

The `setCode` callback still arrives for every called contract, which copies its code out of wasm memory once per transaction (measured at "nothing measurable" in `docs/spikes/measure-what-transactions-on-revm-actually-cost/measurements.md`, section 3). Not sending it for an account whose code the transaction did not change would be a change to revm-wasm's commit (`commit_account` sends it whenever `account.info.code` is set and not empty), and is an optimisation there, not a defect: its contract for the callback is content-addressed and re-depositing is allowed by it.
