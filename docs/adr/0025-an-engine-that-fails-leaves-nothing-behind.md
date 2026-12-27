# ADR 0025: an engine that fails leaves nothing behind

**Status:** accepted

## Context

An EVM answers a call with success, a revert or a halt. It can also FAIL: throw, in the middle, something that says nothing about the call. On webevm 0.18 one way there was the precompile at `0x0a` on the default engine, which needs a KZG library nobody gave it, and another was a contract asking for more memory than a JavaScript array can have.

Such an engine leaves its work half done. The default one leaves the checkpoints of the frames it was in open, with their writes. So `eth_call`, which must change nothing, left writes in the state. A failed transaction had spent the nonce and the gas, with no block. With `stateHistory` or `computeStateRoot` no block could be mined any more. A wasm engine keeps its writes for the end, but an instance that trapped, or that an error unwound through, traps on everything afterwards.

## Decision

**A transaction runs whole or not at all**, and so does the block it is in. When the engine throws, the node closes what was left open and undoes what was written. Reads and traces close every level above the one they started at, not one.

**From a record, not a checkpoint.** A checkpoint copies the accounts, and the wasm engines are fast because nothing does. The state manager already knows how to say what each write replaced, for the undo log. `openUndo` records that for one transaction, and for one block, whatever the options. It costs some microseconds each.

**The error says that it is no revert**, with code `-32000`: `the engine (…) failed on transaction 0x…: … This is not a revert, and nothing it wrote was kept.` A client that retries on `-32603` would only repeat it.

**The transaction is dropped.** It would fail every block it is in. `mine()` fails and names it. The others go back to the queue, but for the later ones of the same sender, whose nonce can no longer come, and which `mine()` would refuse. (Since [ADR 0027](0027-mining-is-turned-on-and-off-and-a-queue-mines-what-can-run.md) those wait too: `mine()` refuses nothing.) One that had taken the place of a waiting transaction gives it back. Interval mining has nobody to tell: it leaves the transaction out, mines the others, and lets those later ones wait, as it does for any it cannot run (ADR 0022).

**Failing is not refusing.** An engine also throws to refuse a transaction before it runs it (`Engine.transact`), and that keeps its own words. The built-in engines say which it is (`EngineFailure`). One given by a consumer that leaves a checkpoint open has failed.

**A wasm engine that threw is replaced** by another instance of the same module, over the same state.

**A state cheat is written whole or not at all** too, whatever stopped it: an `evm_setAccount` with a bad `code` used to leave the balance it had set.

**The precompile at `0x0a` works on the default engine.** Checking a proof takes one point of the trusted setup and a pairing, which the bundle has for the BLS precompiles. So it is written on that (`src/kzg.ts`): no library, no setup file. It is given to that precompile only, because a KZG library in the node's `Common` would also let blob transactions in.

## Considered options

- **Only the precompile.** It leaves every other way there open.
- **Let it fail as a contract call does.** evm2 and revm have it, so the same transaction would have another receipt on the default engine, and its trace (ADR 0024) would be refused.
- **A KZG library.** It brings the whole setup, for a precompile that most apps never call.

## Consequences

- **Chains that 0.18 hurt open and go on**, with this version as with 0.18. The state it saved can hold what the failed transaction had written: its nonce and gas are spent. One kind does not open, with either: saved in the log, without `stateHistory` or `computeStateRoot`, and hurt by a READ. Its later blocks ran on what the read had written, and no record says what that was. It stays in the store as it is.
- A block that fails because a transaction is REFUSED is as before: what ran before it stays in the state (ADR 0019).
- `@ethereumjs/evm` takes any error while it moves the value of a call for a failed call. Only a write of the state could throw there, and the node's never does.
