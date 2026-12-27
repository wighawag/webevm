---
'webevm': minor
---

`evm_setAutomine` (and `anvil_setAutomine`) turns mining at once off and on, so that a test can put several transactions in one block, as on anvil and Hardhat. `hardhat_getAutomine` and `anvil_getAutomine` say which it is.

- Turned on, it mines what waits and can run, in one block. The setting is not in a snapshot, a dump or a saved chain. A timer goes on either way.
- **`mine()` and `evm_mine` no longer fail on a transaction that cannot run**, under manual mining. The others are mined. It waits for its nonce, or is dropped with a `console.warn`, as under interval mining. What ran before it used to stay in the state, without a block, and what came after it was lost.
- **Under manual mining, a transaction with a used nonce, or that its sender cannot pay for, is refused when it is sent**, as on anvil and Hardhat. It used to be accepted, and `mine()` failed.
- When the engine fails on a queued transaction under manual mining, those its sender sent after it wait. They used to be dropped.
- A store of whole dumps (an adapter with `load` and `save`) now has a block that `eth_sendRawTransactionSync` mined under manual or interval mining, whether it succeeds or is refused.
