# ADR 0024: a trace runs on evm2, and must end as the receipt says

- Status: accepted
- Date: 2026-12-27

## Context

`debug_traceTransaction` and `debug_traceCall` are what every debugger reads. The first users here are the games, whose chains run in a browser tab on the DEFAULT engine, and a debugger page beside them.

That engine cannot be watched safely: its `step` event throws from inside its own bookkeeping, and left checkpoints open on the node's state (ADR 0023). And explaining a mined transaction with `eth_call` gave wrong reasons until each difference with the real run was found, one by one.

## Decision

**evm2 traces, on every engine.** `webevm/debug-trace` makes an instance of evm2 for each trace, over the node's own state, and throws it away. A game changes no engine to be debugged.

**On the node's state, inside a checkpoint that is always undone.** evm2 writes through the state manager into its top level and opens no level itself, so however a trace ends (a trap, no memory left, an error in the store) one revert puts everything back. A copy of the state would cost the size of the state, for each trace. The request holds the node's one queue (ADR 0012), so no other sees the state meanwhile, and records of changes are suspended, so neither the undo log, the derived trie nor the persistence hears of it.

**As it really ran.** The state before the block's transactions comes from the undo log (ADR 0013, amended for this), the transactions before it run first, and it runs as a transaction: the same header, sender, nonce, fees, lists, and the same exception for an impersonated contract. The mapping is the one the engine mines with. BLOCKHASH of a number no block has is answered as the node's engine answers it, which on the default one is the hash of the head, and which no receipt would tell. Each undo record says which engine mined its block, since a saved chain can be opened on another. A block that a log replayed on another engine than the one that mined it, or on a base dump whose load gave code back (below), is not traced.

**It must end as the receipt says**, and so must each transaction run before it: status, gas and logs. If not, the request fails and names the transaction and the difference. It is a check of the two engines against each other, on every trace, and is never loosened to let one through.

**What the receipt cannot tell is refused before it.** A transaction that uses all its gas has the same receipt whatever it ran, so a known difference between the engines must be looked for, not waited for. There is one: a contract destroyed, or an account that lost its code, leaves its code in the node's state, and the default engine goes on running it where evm2, like Ethereum, does not. On that engine a trace that uses such an account is refused. So is the trace of a transaction when a later block has a lower number (`blockEnv.number`): the undo log is then no longer in the order of the numbers.

**`loadState` gives such an account its code back**, as it always did, and a revert and a reload with it. That is wrong, but saved chains went on from there, and must replay to the same blocks. It is recorded as a change made since the head, as a cheat is, so a trace of an earlier block runs without it.

**`debug_traceCall` at `pending`** runs where an estimate does, which geth refuses. It is how to see why an estimate failed. No receipt vouches for it: the tests hold it to `eth_call` on random programs.

**An answer too large is an error**, which says what to ask instead. A cut trace looks whole.

**`offset`, and `webevmOutlineTracer`, are ours.** A tab cannot hold a million steps in geth's format, and does not need to: running it again is faster than reading it. So a debugger asks for the calls and the jumps, then for windows. The tracer's name says whose it is, and its format may change until a debugger uses it.

**`webevmRecordingTracer` gives evm2-wasm's recording as it is**, about 15 bytes a step where geth's format takes kilobytes, so a debugger that needs every step can have them: `solidity-debug-wasm` does. `format` is evm2-wasm's number for it, since it is not ours to keep stable.

**A function that gives the tracer, not the tracer**, unlike `consoleLog`: evm2 is half a megabyte compressed, and nobody should load it before they trace. It is loaded before the request takes its turn in the queue, so a slow download stops no block.

## Considered options

- **The step events of `@ethereumjs/evm`, on an EVM and a state of their own.** It would need the copy, and be far slower than evm2 on long runs (ADR 0023).
- **evm2's own geth tracers** (`evm2-inspectors`): see evm-wasm's ADR 0010.
- **`stateHistory` turned on by `debugTrace`.** It costs memory for each block, so it stays a choice. The refusal names it.

## Consequences

- What is not in the undo log cannot be traced: blocks before the window, and those of a dump that did not carry them apart.
- While a trace runs the node answers nobody, and on the main thread the page is frozen. A trace asked with the outline or a window takes less than mining the transaction took.
- The two engines are now compared on real transactions. In more than 16,000 random ones, and in the state tests, they did not differ.
