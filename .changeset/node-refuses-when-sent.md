---
'@webevm/node': minor
---

With `--block-time`, a transaction that cannot be mined is refused when it is sent, with an error that viem and wallets recognise (webevm 0.15). Before, the node returned its hash and dropped it, so a wallet or a web app waited for ever for an account without funds. The same goes for a nonce already used and a fee below the base fee.
