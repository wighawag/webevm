---
'webevm': minor
---

Two fixes for a node that does not mine at once (`miningConfig` `interval` or `manual`), which make it do what anvil and Hardhat do:

- Under `interval` mining, one transaction that cannot run no longer loses the whole block. Before, a wrong nonce or an account that cannot pay made the transactions of every other account in that block disappear. Now it waits when an earlier nonce of its sender may still come, and is dropped with a `console.warn` when it cannot run at its turn. `mine()` under `manual` mining still fails on it.
- **Behaviour change:** `eth_estimateGas` with no block or with `pending`, and `eth_fillTransaction`, measure the gas limit after the transactions that are waiting, instead of on the head. A limit measured without them could be too low, and the transaction ran out of gas. Pass `latest` for the head.
