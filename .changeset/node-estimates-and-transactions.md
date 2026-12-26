---
'@webevm/node': minor
---

Gas estimates are measured in the next block, and allow for its time to be a second later or the one the `--block-time` timer sets, so a contract whose cost follows the clock rarely runs out of gas any more. One sent later than that can still need more. Also, `eth_getTransactionByHash` gives a transaction's signature, lists and `gasPrice`, which ethers needs (webevm 0.17).
