---
'webevm': patch
---

revm engine: a block's `stateHistory` record no longer carries the code of every contract the block merely called. revm's commit hands back the code of each called contract, and the store wrote it at the contract's address again, which recorded it in the block's undo record: 43 KB per block for a 21 KB contract, 2.7 MB over a 64-block window, in memory, in every `dumpState` and in a persistence log's base dump. The store now writes code only when a transaction changes it (a creation, a different code hash), so a block that calls a contract records the same on revm as on the default engine: what it changed. No read changes its answer; dumps written before the fix load as they did and shrink as their oldest records leave the window.
