---
'webevm': minor
---

**Behaviour change:** `eth_estimateGas` with no block or with `pending`, and `eth_fillTransaction`, measure the gas limit in the next block (its number, and the time it would have if it were mined now, `evm_setNextBlockTimestamp` and the other time cheats included) instead of the last one, as anvil and Hardhat do. Pass `latest` for the last block. `eth_call` does not change.

When nothing sets that time, the limit is also tried in a block a second later, or in the one the interval timer will mine, and raised if it does not hold there. A contract whose cost follows the clock used to get too low a limit now and then, and its transaction ran out of gas. This costs one more execution per estimate, and a second search when the limit has to be raised. A transaction sent later than that can still need more.
