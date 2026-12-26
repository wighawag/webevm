---
'webevm': minor
---

Transactions that wait for the next block (`miningConfig` `interval` or `manual`) behave as on other nodes:

- `eth_getTransactionByHash` returns a waiting transaction, with a null `blockHash`, `blockNumber` and `transactionIndex`. It was `null` until the transaction was mined, so an app could show one it had just sent as not found.
- **Behaviour change:** a second transaction with the same sender and nonce replaces the one that waits, when both its fees are at least 10% higher (Hardhat's rule, and geth's within a wei). Otherwise it is refused with `replacement transaction underpriced`. Before, it was accepted and the first one was mined, so a wallet's cancel or speed up did nothing; under `manual`, `mine()` failed. The same transaction sent again is still accepted, and now waits once.

An impersonated contract can send a transaction, under every mining and on every engine: `evm_sendRawTransactionAs` no longer applies EIP-3607 to a claimed sender that did not sign. A transaction its sender did sign is still refused when that sender holds code. An engine of your own is told by the new `TransactionRequest.allowContractSender`, and refuses such a transaction if it ignores it.
