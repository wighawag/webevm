---
'@webevm/node': minor
---

With `--block-time`, a transaction that waits for its block is found by its hash, and a wallet can speed it up or cancel it: one with the same nonce and both fees at least 10% higher replaces it, and one that pays less is refused (webevm 0.16). Before, an app could show a transaction it had just sent as not found, and a cancelled one was mined all the same.

An impersonated contract can send transactions, as on anvil and Hardhat.
