---
'webevm': minor
---

`createNode({engine, traceFailures: traceFailures()})`, from the new `webevm/trace-failures`, on the evm2 engine: an `eth_call`, an `eth_estimateGas` or an `eth_fillTransaction` that fails says what ran. The `RpcError` carries `trace`: every call and create, how each one ended, and for those that failed the jumps and the last program counter, with the code of the contracts. With source maps, that names the Solidity lines.

Nothing changes without it. With it, the error's code, message and data are the same, a call that succeeds costs nothing, and one that fails is run a second time, unseen. It takes `webevm/evm2` with evm2-wasm 0.2.0; a node on another engine is refused when it is created.

`Engine` has a new optional member, `recordsFrames`, for an engine of your own.
