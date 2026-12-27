---
'webevm': patch
---

An `evm_revert` or a `loadState` after a save that failed is saved, or fails. With a store that keeps a log (`createIndexedDBPersistence()`), it answered as if it had been saved: after a reload, what it had undone was back, unless something else had changed the chain meanwhile.
