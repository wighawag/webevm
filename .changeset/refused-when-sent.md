---
'webevm': minor
---

Under `interval` mining, a transaction that cannot be mined is refused when it is sent, as on anvil and Hardhat. Before, `eth_sendRawTransaction` returned a hash, the transaction was dropped when the block was mined, and its client waited for ever.

- **Behaviour change:** with `miningConfig` `interval`, sending a transaction whose sender cannot pay, whose nonce is used, or whose sender holds code now fails with the same `-32000` error as with `auto`. One that a waiting transaction will fund is still accepted, and so are several that are affordable one by one. One sent before the transaction that funds it is refused, even when its nonce is ahead. `manual` mining still says it at `mine()`. For a sender that holds code, the error is now `sender not an eoa` on every engine, instead of the engine's own words.
- **Behaviour change:** a fee below the base fee is refused when it is sent, whatever the mining, with `max fee per gas less than block base fee` on every engine. Before, `auto` mining gave the engine's own words, `mine()` failed under `manual`, and the transaction was dropped under `interval`.
- **Behaviour change:** `eth_estimateGas` and `eth_fillTransaction` answer `insufficient funds for transfer` (`-32000`) for a value the sender does not have, instead of `execution reverted` (`3`). So does `eth_sendTransaction` of `@webevm/devnode` without a `gas`.
