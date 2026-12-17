---
title: revm's commit re-deposits the callee's code on every transaction that merely CALLS it
date: 2026-08-11
status: open
---

Noticed while counting host callbacks for `measure-what-transactions-on-revm-actually-cost`: every transaction to an EXISTING contract causes one `setCode(codeHash, code)` write callback plus the `#code.set(address, code)` it triggers inside the next `setAccount` (`src/revm-state-store.ts`), even though the bytes are identical to the ones already in the node's code map and nothing deployed anything. Measured per transaction: the 3-SSTORE shape does `setAccount` 3, `setCode` 1, `setStorage` 3, and the 256-cold-SLOAD shape does `setAccount` 3, `setCode` 1 and no storage writes at all (`docs/spikes/measure-what-transactions-on-revm-actually-cost/measurements.md`, section 3). It costs one Map write out of four to seven, i.e. nothing measurable, and it is correct — the key IS the content hash — so this is a redundancy rather than a bug. Left alone, being outside that task; worth a look only if the code map ever becomes something more expensive to write than a `Map`.

## Update (2026-12-17)

The code map became "something more expensive to write than a `Map`" once `stateHistory` existed: every code write records its prior for the block's undo record, so this re-deposit put the whole code of every called contract in every block's record (43 KB per block for conquest's game, 2.7 MB over a 64-block window; `docs/spikes/revm-history-records-carry-called-code/measurements.md`). Fixed in the store: `setAccount` (`src/revm-state-store.ts`) now writes the pending code only when the commit changes the account's code (absent account, different code hash, or no code held at the address), and `setCode` keeps the array already indexed under the hash. STILL OPEN, and the reason this note stays: the callback itself. revm-wasm still sends `setCode` for every called contract, one copy of the code out of wasm per transaction, which the store now drops. Removing that is a change to revm-wasm's `commit_account`, not to webevm.
