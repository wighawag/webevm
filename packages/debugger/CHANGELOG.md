# @webevm/debugger

## 0.1.1

### Patch Changes

- 1732069: It has its colours in a production build of Vite too, in an app that sets `color-scheme` from its page: it had no background and white text there.
- 12c96d6: It takes solidity-debug-wasm 0.2, which finds why a transaction reverted on a Besu node too.

## 0.1.0

### Minor Changes

- 51e1039: The first version: `openDebugger` opens a transaction, or a call that was refused, in its Solidity source at the line that failed. Variables, state, calls, one line at a time in both directions. On webevm in the page, a Hardhat or anvil node, or a live node that serves traces.
