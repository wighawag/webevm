---
'webevm': patch
---

A mined block costs about 1 KB of memory instead of 36 KB, so a node left mining on an interval no longer grows by a gigabyte a day. The node kept a full `Block` for every block, and now keeps one for the head only and rebuilds the others from their header record when an `eth_call` or an `eth_estimateGas` at an older block needs one. The records it keeps are also stored as compact strings: a block with one transfer went from 39 KB to 5 KB. Loading a dump is faster too, since it no longer builds every block (28,800 empty blocks load in a few milliseconds instead of 2 seconds). A dump whose head is malformed is now refused before anything is loaded, and a malformed block below the head is no longer noticed by the load, only by a call at that block.
