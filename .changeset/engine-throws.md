---
'webevm': minor
---

An engine that fails in the middle of its work, which is not a revert, no longer damages the chain. On the default engine a contract that called the precompile at `0x0a`, even in an `eth_call`, left its writes in the state, and with `stateHistory` or `computeStateRoot` no block could be mined afterwards.

- Whatever the engine wrote is undone, for a transaction, a whole block, a read, a trace or a state cheat, and the chain goes on. The request fails with `-32000` and `the engine (…) failed on …: … This is not a revert, and nothing it wrote was kept.`
- The transaction is dropped, and its nonce can be used again. `mine()` names it, and puts the others back in the queue, but for the later ones of the same sender. Interval mining mines the others.
- `evm_setAccount` with a parameter it refuses no longer writes half of the account.
- An `eth_call`, `eth_estimateGas` or `eth_fillTransaction` with a negative `value` is refused with `-32602` on every engine. evm2 and revm used to run it.
- A wasm engine that trapped is replaced by a new instance. It used to fail on everything afterwards.
- The precompile at `0x0a` (point evaluation, EIP-4844) works on the default engine, with the answers and the gas of evm2 and revm. Blob transactions are still not supported.
