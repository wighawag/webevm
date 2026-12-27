---
'webevm': minor
---

A saved chain no longer fails to open, or opens a little different, after a contract was destroyed in the transaction that made it (default engine), or an EIP-7702 delegation was removed (revm and evm2).

- The code of such an account stayed in the state, and came back with the account at the next `loadState`, `evm_revert` or page reload. It now goes with the account, on every engine, and `loadState` gives nothing back. The default engine no longer runs a destroyed contract, and `eth_getCode` no longer answers a removed delegation.
- Chains saved by an earlier webevm open, including those that 0.18 refused, and those that went on after it had brought the account back. Nothing in the store is written before the chain has opened. When a log can be read in two ways and holds no state root that decides, it opens as the version that wrote it opens it, and a `console.warn` says so.
- webevm 0.18 opens what this version saves, but for a log in which a later block uses a destroyed contract, on the default engine. It leaves such a store as it is.
- The error for a saved chain that cannot be replayed says that the data is still there.
- A hand-written dump needs an account, with its code hash, for each `code` it has.
