---
'webevm': minor
---

**Behaviour change:** `eth_estimateGas` with no block or with `pending`, and `eth_fillTransaction`, measure the gas limit in the next block (its number, and the time it would have if it were mined now, `evm_setNextBlockTimestamp` and the other time cheats included) instead of the last one, as anvil and Hardhat do. A contract whose cost depends on the time could get too low a limit on a chain that mines at once, and its transaction ran out of gas. Pass `latest` for the last block. `eth_call` does not change.
