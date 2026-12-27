# ADR 0023: a failed read is run again to say what ran

- Status: accepted
- Date: 2026-12-26

## Context

`execution reverted` with raw data is all a failed read says. A developer wants the Solidity line, and a reason when the contract gave none (no such function, no code at the address, out of gas in a nested call). Both need to know which calls ran, how each ended and at which program counters. Only the engine knows.

ADR 0018 rejected a general tracer on the engine seam and said that one, if ever wanted, is its own decision. This is that decision, and it is not a general tracer either.

## Decision

**`createNode({traceFailures: traceFailures()})`, from `webevm/trace-failures`.** An `eth_call`, an `eth_estimateGas` or an `eth_fillTransaction` that fails while executing rejects with the same `RpcError` as before, which also carries `trace`: the calls and creates in order, how each ended, the code of those that failed, and their jumps and last program counter.

**The node reports facts.** It knows no ABI and no source (ADR 0021). Turning program counters into lines, and a failure into a sentence, belongs above it.

**The failure is run a second time, with recording on.** Recording the first run would slow down every read. The second run is made at once, inside the same request: the state is the one the read saw, with its overrides and its block, and no other request can come in between (ADR 0012). Only the failure that is the answer is run again, not the probes of an estimate.

**It cannot be seen, and cannot get in the way.** It commits nothing, moves no clock, and delivers no `console.log` entry. If it breaks, or does not end with the same data and the same gas as the first run, there is no `trace` and the error is untouched.

**It is bounded, and runs on an instance of its own.** Gas does not bound what a recording holds, so frames, data, code and jumps have limits, and the trace says what was left out. evm2 records on a second wasm instance over the same state, because one that runs out of stack or memory can never be used again.

**`trace` is not JSON-RPC data.** It is not enumerable, so printing or comparing an error shows what it did before. Only webevm's own Worker client carries it across.

**evm2 only.** An engine declares that it can (`Engine.recordsFrames`), as it declares call recording, and a node that asks for it is refused at construction when it cannot.

- **revm** does not: its inspector does not build for wasm without a workaround, and evm2 is there.
- **The default engine** was built and then removed. `@ethereumjs/evm` has the events for it, but its `step` event is not safe to listen to on the node's own state: for a REVERT that names gigabytes it throws a plain error from inside its bookkeeping, before gas is charged. Checkpoints stay open, so an `eth_call` left writes on the chain and mining stopped. The event also copies the memory and the stack at every instruction, which turned a call of milliseconds into one of half a minute. Doing it right takes an EVM and a state of their own.

**An injected object, not a flag**, as for `consoleLog`: the core imports the module by type only, so an app that does not ask ships none of it.

## Mined transactions

*(2026-12-27: `debug_traceTransaction` (ADR 0024) runs one as it ran, which this can only approximate: the block before has neither the transactions mined before it in its block, nor a cheat made since.)*

One that failed is explained by replaying it with `eth_call` on the block before, which then carries a trace. Two figures make that safe:

- `trace.gasUsed` is what the transaction would have been charged. When it is not the `gasUsed` of the receipt, the replay may not have run as the transaction did, and must not be used to explain it. This errs on the safe side: a faithful replay can differ too, for a transaction whose access list names a slot it uses, or a failed EIP-7702 one, which keeps its refund.
- `trace.intrinsicGas`: the `gas` of an `eth_call` comes on top of it, while a transaction's limit includes it. To replay a transaction, take it off the limit.

## Consequences

- A read that succeeds costs nothing. One that fails costs a second, slower run: a few hundredths of a millisecond more for an ordinary call, and 65 ms for one that burns 16.7 million gas in a tight loop.
- `debug_traceCall` is not offered by this. The frames hold most of what geth's `callTracer` returns (not the logs, nor what a SELFDESTRUCT sent), so it could be built on them.
