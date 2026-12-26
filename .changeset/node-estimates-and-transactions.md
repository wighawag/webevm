---
'@webevm/node': minor
---

Gas estimates are measured in the next block, so a contract whose cost follows the clock no longer gets too low a limit, and `eth_getTransactionByHash` gives a transaction's signature, lists and `gasPrice`, which ethers needs (webevm 0.17).
