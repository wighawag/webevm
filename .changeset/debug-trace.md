---
'webevm': minor
'@webevm/node': minor
---

`debug_traceTransaction` and `debug_traceCall`, with the new `debugTrace` option of `createNode` and `webevm/debug-trace`. They need `evm2-wasm` 0.3 or later.

- Steps, `callTracer` and `prestateTracer`, in the format of Ethereum's specification. JavaScript tracers and `debug_traceBlock*` are not supported.
- On every engine: the trace runs on evm2, which is loaded at the first one. A transaction is run again exactly as it ran, and the request fails if it does not end as its receipt says.
- A trace that is too large is refused, with what to ask for instead. `offset` (with `limit`) asks for a window of steps, and `webevmOutlineTracer` for the calls and the jumps. Both are webevm's own, and may change.
- `debug_traceTransaction` works on the blocks of the `stateHistory` window.
- webevm-node has both. `cast run` and SolDB can use them.

`dumpState` with `stateHistory` has two more fields for each block (`history[].transactions`, and `history[].engine`). A dump of an older webevm loads as before, and an older webevm loads a new one.

An `eth_call` at a past block no longer gives another answer than that block did for a contract that was destroyed since (default engine), or for an account whose EIP-7702 delegation was removed, once the state was loaded or reverted (evm2 and revm).

webevm-node's log says "for a reason that was not found" where it said "but not when run again", which was wrong when the second run failed for another reason.
