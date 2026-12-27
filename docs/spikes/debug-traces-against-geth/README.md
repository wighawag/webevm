# Traces, compared with geth, anvil and Hardhat

The same signed transactions, mined by each node and traced by each, compared field by field. This is what `debug-trace.spec.ts` holds webevm to: `fixture.mjs` writes geth's answers, as digests, to `packages/webevm/test/fixtures/geth-traces.json`.

- `Scen.sol`, `compile.mjs`, `scenarios.mjs`: 45 transactions. Calls of every kind, creations that work and fail, reverts, precompiles, SELFDESTRUCT, out of gas, refunds, four transactions in one block, types 0, 1, 2 and 4, and code that stops in each way there is. webevm mines no blob transaction (type 3).
- `nodes.mjs`: starts geth, anvil, Hardhat, or webevm on either engine.
- `compare.mjs [geth|anvil|hardhat|webevm] [webevm|evm2]`: prints each kind of difference, with examples. It also compares 14 calls with `debug_traceCall`.
- `random.mjs [first seed] [how many]`: random programs, as calls, against geth.
- `fixture.mjs`: writes the fixture. `saved-by-0.18.mjs` writes another, a chain saved by webevm 0.18.0.

To run: `npm i --no-save solc@0.8.30 viem hardhat@3` in this folder, `pnpm build` at the root, `node compile.mjs`, then for example `GETH=/path/to/geth node compare.mjs geth webevm`.

## Results, 2026-12-27

**geth, commit 7d452b5 (after 1.17.13), 45 transactions and 14 calls, 85,844 steps; and 2,000 random programs, 950,000 steps.** Every step has the same program counter, opcode, gas, cost, depth, refund, stack, memory, storage and return data. Every call has the same type, addresses, value, gas, input, output, reason and logs. What differs:

| Difference | Which |
|---|---|
| The words of an `error` | left to each client by the specification |
| `prestateTracer` lists the account that a delegation made by the same EIP-7702 transaction points to | geth does not, though its code runs |
| `prestateTracer` lists a slot whose SLOAD or SSTORE ran out of gas | geth does not |
| With `diffMode`, geth's `post` has `{codeHash: 0x00…}` for an address that never existed | webevm has nothing |
| A `debug_traceCall` without a gas price | geth runs it as if the base fee were 0, webevm with that of the block, as its `eth_call` |
| A `debug_traceCall` without `gas` | each has its own limit |

geth 1.17.3, a release, differs in three more: a halted step can have a cost, a step of INVALID has no `error`, and `refund` is the one after an SSTORE. The specification says otherwise, and geth has changed since.

**anvil 1.7.1.** The same steps, stacks, memory and calls. It differs in what the specification settles against it: `gas` is that of the block so far, a call's `gas` leaves out what a transaction pays first, a CREATE's cost has the gas it hands over, `refund: 0` is written, errors are Rust's (`Some(InvalidFEOpcode)`), an SLOAD after an access list warmed the slot does not show it in `storage`, logs of failed calls are kept, with their index in the transaction and not in the block, and an empty deployment has one step, a STOP.

**Hardhat 3.25.0 (EDR 0.27.2).** As anvil, but `gas` is right. It could not mine a call to a contract after a twin with the same code was destroyed in the block before ("Contract with code hash … does not exist"), and then answered most calls with that error, so `debug_traceCall` was hardly compared.

**webevm on the default engine and on evm2**: no difference.
