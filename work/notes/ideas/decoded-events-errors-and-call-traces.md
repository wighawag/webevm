---
title: Decoded events, errors, call traces and Solidity stack traces, as Hardhat's EDR and anvil show them
date: 2026-12-23
---

On webevm a failing transaction says `execution reverted` with raw data, and a mined one gives raw logs. Hardhat (through EDR) and anvil or `forge test -vvvv` show more: the event and the error by name with their arguments, the tree of calls that led there, and in Hardhat's case the Solidity line that reverted. The consumer asking for it is rocketh's in-process chain (rocketh `work/specs/ready/in-process-chain.md`), which would replace anvil and Hardhat's in-process network for deploy scripts and TypeScript tests, where this output is what people debug with.

This note splits the request into four parts, because they need very different things and only one touches the engines. It designs nothing past that.

## What exists

- **`console.log`** is delivered, decoded and formatted, on all three engines (ADR 0018).
- **Revert data reaches the client whole**, in a Worker too, so viem decodes a custom error when the caller gives it the ABI.
- **rocketh decodes the revert reason** of a mined transaction that failed (`decodeRevertData` in `@rocketh/core`), from the ABI of the contract it called and by replaying it with `eth_call`. A custom error of ANOTHER contract further down the call is reported by selector only.

## 1. Events: no change here

A receipt's logs hold everything needed. What is missing is the ABI by address, and the one who deployed the contracts has it. rocketh knows the ABI of every contract it deployed or loaded, so it can print decoded events for a transaction it sent. webevm has no ABIs and should not learn them.

## 2. Errors: almost nothing here

The same, with one gap: to name an error thrown by a nested contract, the decoder needs to know WHICH contract threw it, or has to try the errors of every known ABI by selector. Trying them all works today with no change and is ambiguous only when two contracts declare the same selector with different meanings, which is rare. Knowing the address exactly needs part 3.

## 3. Call traces: this one is ours

The tree of calls (type, from, to, value, input, output, gas, success, and the logs and creations in order) is known only to the engine. ADR 0018 rejected a general tracer on the seam and said that one, "if one is ever wanted, is its own decision". This is that decision.

What looks feasible:

- **The precedent fits.** `recordCallsTo` already records call frames on the three engines, as an opt-in the engine declares and `connectEngine` enforces, with nothing paid when it is off. A tracer would be a second capability of the same shape. On evm2 the recording is an `Inspector` installed only for a request that asks; on the default engine it is a `beforeMessage` listener, which has an `afterMessage` counterpart.
- **On the wasm engines it is a change of the outcome format** in `revm-wasm` / `evm2-wasm`, released before webevm can use it, as `recordedCalls` was (format 5).
- **The output can be a known one.** `debug_traceTransaction` and `debug_traceCall` with geth's `callTracer` give a tree that existing tools read. A decoder for it then also works against anvil or a real node.

What needs care:

- **Replaying a mined transaction.** `debug_traceTransaction` is asked AFTER the transaction. The node keeps only bounded history (`stateHistory`, ADR 0013), so it either re-executes from history when it has it, or records the trace while mining, which has to be asked for in advance. Recording during execution is simpler and exact; it costs memory per transaction.
- **Frames that never run** (a call too deep, a value the caller cannot afford) are not recorded today, and a trace should show them.
- **It is an observation, not state**: as for `console.log`, not in a dump, and gas and results must stay byte-identical with it on.

## 4. Solidity stack traces: the large one, and not here

"Reverted at `Counter.sol:14`, called from `Factory.sol:30`" needs, besides the engine, the compiler's source maps and AST, matched to the deployed bytecode. It also needs a step-level trace (the program counter at each jump and at the revert), which is far more data than part 3. EDR does this with a large body of heuristics.

It belongs in a package above the node, or not at all. Two shorter routes to look at first:

- **Only the innermost location**: the program counter where the revert happened, mapped once through the source map. One number per reverting frame, so it could be a field of part 3's trace, and it answers the usual question.
- **Reusing EDR's own code.** EDR is MIT (ADR 0003). Whether the part that builds stack traces can be used without the rest, or compiled to wasm, was not checked.

## Where each part would live

| Part | Home | Needs from webevm |
| --- | --- | --- |
| Decoded events | rocketh, or a small package shared with it | nothing |
| Decoded errors | the same (rocketh does the direct case today) | nothing, or the trace to be exact |
| Call trace | webevm, with an engine capability | a new optional field on the seam, and a wasm outcome format |
| Decoding a call trace | with the events and errors | the trace |
| Location of a revert | the trace carries the program counter; the mapping lives above | one field per reverting frame |

The dividing line is ADR 0018's: the engine and the node report raw facts, and decoding happens above them, once.

## What would have to be decided

1. **Is a trace asked for per request, or switched on for the node** (as `consoleLog` is)? Per request suits `debug_traceCall`; a mined transaction needs the second, or history.
2. **The shape**: geth's `callTracer` JSON over RPC, a structured API on the node, or both.
3. **All three engines at once**, or the default engine first with the others refused at construction, as `console.log` started.
4. **How long traces are kept**, and what `debug_traceTransaction` says for one that is gone.
5. **Who owns the decoder**: rocketh, or a package both rocketh and a plain webevm user can use. It has to be usable in a browser, for the playground.

## Suggested order

Events and nested errors first, in rocketh: most of the value, no change to any node, and they work against anvil and live networks too. Then the call trace here. Then the location of a revert. Full stack traces only if that turns out not to be enough.
