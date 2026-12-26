---
'webevm': minor
---

`eth_getTransactionByHash`, and blocks with full transactions, report a transaction whole, as other nodes do: `r`, `s` and `v`, `yParity` and `accessList` but for a legacy one, and `authorizationList` for a type 4. ethers stopped on a transaction without `r`. A chain saved by an earlier webevm answers the same, with nothing to convert.

**Behaviour change:** `gasPrice` was `null` for a transaction with `maxFeePerGas`. It is now what the transaction paid per gas, or `maxFeePerGas` while it waits for its block. A legacy transaction signed without a chain id no longer reports one.
