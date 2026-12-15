---
'webevm': patch
---

Opening a persistence log store no longer writes to it. Since 0.11.0, `createNode` with a log adapter (`createIndexedDBPersistence()`) on a store holding no base dump of its chain (an empty store, another chain id's, or one saved by 0.10) wrote a base dump at once, so a node that only opened the store to look (a restore probe created without `initialBalances`, say) fixed that genesis for every later node, which then restored it instead of building its own. The base dump is now written just before the node's first block or state cheat, followed by that change's record, as 0.10 wrote nothing until the first block. A node that only reads and is disposed leaves the store exactly as it found it: an empty store stays empty, another chain's base stays, and a chain saved by 0.10 stays as it was and still loads. A `loadState` or `evm_revert` on such a store writes its base dump as before.
