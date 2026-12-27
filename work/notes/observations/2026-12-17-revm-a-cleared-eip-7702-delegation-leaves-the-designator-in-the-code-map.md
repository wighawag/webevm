---
title: On revm, clearing an EIP-7702 delegation leaves the designator in the node's code map
date: 2026-12-17
status: resolved
---

Noticed while fixing the called-contract code in revm's `stateHistory` records (`docs/spikes/revm-history-records-carry-called-code/measurements.md`), by a reviewer reading `setAccount` in `packages/webevm/src/revm-state-store.ts` and then reproduced. It is not caused by that fix: the path is the same before and after it.

A type-4 transaction whose authorization names the zero address clears the authority's delegation. revm commits the account with the empty code hash and sends no `setCode` for it (revm-wasm's `commit_account` skips empty code), and the store's `setAccount` writes code only when one is pending, so the 23-byte designator stays in the node's code map under the authority's address while the account says it has no code. Execution on revm is right (it reads code by hash). What reads the map by address is wrong:

- `eth_getCode(authority)` answers the old designator; the default engine answers `0x`.
- `dumpState` carries the designator (reproduced), and `loadState`'s `putCode` rewrites the account's code hash from it, so a reload (and `evm_revert`, which loads a dump) would bring the delegation back (traced by reading `loadState` in `src/node.ts`, not reproduced).
- The block's undo record has no code entry for the clear, where the default engine's has the designator as the prior.

Reproduced on `6721f70` plus the fix, node v24.19.0, revm-wasm 0.6.0, with `stateHistory: {blocks: 16}`: delegate to `0x00000000000000000000000000000000000d0d0d` (block 1), delegate to it again (block 2), clear (block 3), all three with status 1. Default engine: `eth_getCode` after the clear `0x`, the dump's code for the authority `0x`. revm: both still `0xef010000000000000000000000000000000000000d0d0d`. No test drives a clear: `runSetCode` in `test/helpers/hardforks.ts` only sets a delegation.

A fix shape, not taken here: in `setAccount`, when the account arrives with the empty code hash and the code map holds non-empty code at the address, write empty code there (through `setCodeAt`, so the record gets the prior), as the default engine's `putCode` does. The neighbouring task `work/tasks/backlog/a-deleted-accounts-code-survives-in-none-mode-and-reload-resurrects-it.md` is the same family (code left in the map without an account) on both engines.

Resolved on 2026-12-27 by ADR 0026.
