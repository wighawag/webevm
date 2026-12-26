---
'webevm': minor
---

`eth_getTransactionByHash`, and blocks with full transactions, report a transaction whole, as other nodes do: `r`, `s` and `v`, `accessList` but for a legacy one, and `authorizationList` for a type 4. ethers stopped on a transaction without `r`. There is no `yParity`, as on Hardhat: `v` says it, and ethers 6.0 to 6.6 throws when it gets both. A chain saved by an earlier webevm answers the same, with nothing to convert.

**Behaviour change:** `gasPrice` was `null` for a transaction with `maxFeePerGas`. It is now what the transaction paid per gas, or `maxFeePerGas` while it waits for its block. `chainId` is the one the transaction was signed for, so a legacy one signed for none no longer reports any.
