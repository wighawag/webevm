---
'@webevm/node': minor
---

With `--block-time`, a transaction with a wrong nonce no longer loses the other transactions of its block, and gas estimates count the transactions that are waiting (webevm 0.14).
