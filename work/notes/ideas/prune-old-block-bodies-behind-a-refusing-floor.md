---
title: Keep only the last N blocks' bodies, receipts and transactions, and refuse ranges below the floor
date: 2026-12-15
---

Conquest's spike 8 (Q5) prototyped pruning a saved dump to its last 128 blocks: 3.3 MB instead of 17.8 MB after 150 normal cycles, reloads correct, the node working on. It also found the danger: `eth_getLogs` from block 0 then answered only the logs it kept (8 of 20) with no error, so an indexer refolding from scratch would build a partial board silently. With the persistence log (ADR 0019) the per-block save no longer depends on the chain's length, so what pruning would still buy is a smaller base dump (a cheaper compaction and a faster reload) and less memory, for apps that never read old blocks.

A clean path on top of the log:

- An option, e.g. `createNode({keepBlocks: N})`, with a FLOOR: the oldest block whose header, receipts, transactions and logs the node holds. Mining drops the block that falls below it from `blockStore`, `blockByHash`, `receipts`, `transactions` and `allLogs` (their maps make that cheap); the base dump then carries only what is held, plus the floor, so the dump format gains one optional field and an old dump has floor 0.
- Every read below the floor REFUSES, `-32000` naming the floor and the option, as `stateHistory` refuses old state: `eth_getBlockByNumber` / `ByHash`, `eth_getTransactionReceipt` / `ByHash` of a dropped transaction (a hash index would have to remember dropped hashes, or say "unknown or below the floor"), `eth_getLogs` with any part of its range below it (never a short answer), `eth_feeHistory` reaching below it. `BLOCKHASH` keeps its 256-block window, so N would have to be at least 256 or the hashes kept separately.
- The `stateHistory` window must fit above the floor (refuse `keepBlocks` smaller than the window at construction).
- The persistence log needs nothing new: a block record is replayed onto the base dump as now, and a replay that drops blocks below the floor is the same code as mining.
- What a consumer must do: treat a refused refold as "this chain cannot be re-indexed from scratch", which is the trade the human accepted for the offline table.

Not built because it changes what the RPC answers for old blocks, which is a product decision, and the persistence log already removes the cost spike 8 was measuring.
