/**
 * evm.spec.ts — drives each in-browser EVM backend in a real Chromium under
 * Playwright via playwright-browser-harness, asserts correctness, and prints the
 * measured timings. It also measures per-backend bundle size by building each
 * cut alone with esbuild and weighing the output (gzipped + raw).
 *
 * Build + serve ONCE for the whole file (the cut bundles all backends), reusing
 * the harness's `buildBundle` (with the `nodePolyfills` preset for ethereumjs/
 * tevm's buffer/process needs) + its COOP/COEP server via the `prebuilt` mount.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve, join} from 'node:path';
import {mkdtemp, copyFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {gzipSync} from 'node:zlib';
import {createRequire} from 'node:module';
import {
	mountHarness,
	buildBundle,
	startServer,
} from 'playwright-browser-harness';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut.ts');

const BACKENDS = [
	'ethereumjs-tuned',
	'ethereumjs-default',
	'tevm',
	'webevm',
	'webevm-trusted',
	'webevm-fabricated',
	// The node WITH the optional `webevm/revm` engine installed, on BOTH
	// halves of the seam: the configuration a consumer actually ships when they opt
	// into revm, and therefore the one the README's frame number has to come from.
	// Distinct from both neighbours: `webevm` is the same node on
	// `@ethereumjs/evm` (so the delta between them IS the engine swap), and `revm`
	// below is RAW revm owning its own state with no node in the path at all.
	'webevm-revm-engine',
	'revm',
	// `computeStateRoot: true` on each engine's node row, one option added and
	// nothing else (see backend-slim-node.ts). APPENDED, so every row above keeps
	// its place: `ethereumjs-tuned` still pins each gas reference first and the
	// rows above compare exactly what they compared before. These two are held to
	// the same gas (a root is computed after execution and must not change what
	// execution charges), which widens the gate by two rows and changes nothing it
	// already asserted.
	'webevm-computestateroot',
	'webevm-revm-engine-computestateroot',
	// evm2 in the two places revm is: under the node (`webevm/evm2`) and raw.
	// APPENDED for the same reason, and held to the same gas.
	'webevm-evm2-engine',
	'evm2',
] as const;

// What `computeStateRoot: true` adds to a block as a function of the storage
// slots it changed (see helpers/root-update.ts). A separate measurement, not a
// backend: it runs no part of the gated scenario. 300 is the "few hundred slots"
// a realistic game block changes, which is the size the README's claim and the
// task's observation threshold are about.
const ROOT_UPDATE_SIZES = [1, 10, 100, 300, 1000];
const rootUpdateRows: Record<string, unknown>[] = [];

// The revm-wasm module ships prebuilt inside the `revm-wasm` package, so there is
// nothing to build and nothing to vendor: this is where the served copy comes
// from, and where the bundle-size row weighs it.
const revmWasmPath = require.resolve('revm-wasm/revm.wasm');
const evm2WasmPath = require.resolve('evm2-wasm/evm2.wasm');

const TX_COUNT = 20;
const SUM_TO = 2000;
const EXPECTED_SUM = ((SUM_TO - 1) * SUM_TO) / 2; // 1999000
const KECCAK_ITERS = 2000;
// One simulated on-chain-game frame = this many small view reads back to back.
const FRAME_CALLS = 100;
const FRAME_BUDGET_MS = 16.6; // 60fps
// Cross-backend keccak correctness: every backend must produce the SAME chained
// keccak256 result. We don't hardcode the value — we assert all backends agree
// (and the first run pins it), which catches any keccak/abi.encodePacked drift.
let keccakReference: string | undefined;
// Cross-backend GAS equality. Every backend implements the same spec, so the same
// call MUST cost the same execution gas. This is the gate for ever replacing the
// interpreter (e.g. with a Rust/Zig wasm EVM): engines that disagree on gas
// disagree on where execution runs OUT of gas, so a client that replays the chain
// would fork. Matching return values is NOT sufficient — gas must match too.
const gasReference: Record<string, string> = {};

const collected: Record<string, unknown>[] = [];

/**
 * THE DEFAULT ENTRY POINT'S BUNDLE BASELINE, pinned deliberately.
 *
 * Story 3 of `work/specs/tasked/revm-engine-behind-eth-call.md` is "I pay
 * nothing for a feature I do not use": a consumer who imports
 * `webevm` and never `webevm/revm` must ship no revm. That
 * promise is only worth what enforces it, so these numbers are an ASSERTION and
 * not a printed row — measured with the esbuild config below, by
 * `revm-engine-subpath`, the change that added the subpath.
 *
 * WHAT THEY SAY, precisely: the same measurement immediately BEFORE that change
 * was 412.3 KB raw / 124.0 KB gzip, so adding a whole second EVM engine to the
 * package cost the default entry 0.1 KB — and that 0.1 KB is not revm. It is the
 * node-side `getBlockHash` accessor added to `EngineContext` (real core code,
 * a few lines in `node.ts`). Zero bytes of `revm-wasm` are in this graph, which
 * is what the metafile check below states directly.
 *
 * Re-pin DELIBERATELY when the default entry legitimately grows, in the same
 * change that grows it, and say why in the changeset. A red assertion here means
 * either that or an accidental import into the core graph.
 *
 * RE-PINNED FORTY TIMES SINCE. Most recent first:
 *
 * 543.9 -> 546.3 KB raw / 167.5 -> 168.4 KB gzip, by reading what webevm 0.18 saved with code
 * left in it (ADR 0026).
 *
 * 538.6 -> 543.9 KB raw / 164.9 -> 167.5 KB gzip, by what undoes the work of an engine that
 * failed (ADR 0025), and the precompile at 0x0a (`src/kzg.ts`, 2.2 KB raw / 1.5 KB gzip), whose
 * pairing was in the bundle already.
 *
 * 533.3 -> 538.6 KB raw / 162.8 -> 164.9 KB gzip, by `debugTrace` (ADR 0024): the state a
 * mined transaction started from, kept in the undo log and its dump, and what
 * `debug_traceTransaction` and `debug_traceCall` check before they load the tracer. Half of
 * it is text of refusals. The tracer, evm2 and the formats are in `webevm/debug-trace`,
 * which this entry does not import.
 *
 * 533.0 -> 533.3 KB raw, gzip unchanged, by `traceFailures` (ADR 0023): the node
 * runs a failed read again when it was given a tracer. The 0.3 KB is that call
 * and its three throw sites. The recorder and everything else are in
 * `webevm/trace-failures`, which this entry does not import.
 *
 * 532.1 -> 533.0 KB raw / 162.5 -> 162.8 KB gzip, A TRANSACTION IS REPORTED WHOLE, AND
 * AN ESTIMATE HOLDS IN A LATER BLOCK (ADR 0022). The 0.9 KB reads a signature and the
 * lists off the signed bytes, and tries a limit once more. Nothing was imported.
 *
 * 530.7 -> 532.1 KB raw / 161.9 -> 162.5 KB gzip, WAITING TRANSACTIONS ARE FOUND AND
 * REPLACED, AND AN IMPERSONATED CONTRACT SENDS (ADR 0022, ADR 0002). The 1.4 KB is the
 * replacement rule and its refusal, and the default engine's exception to EIP-3607.
 * Nothing was imported.
 *
 * 529.4 -> 530.7 KB raw / 161.5 -> 161.9 KB gzip, WHAT THE TIMER WOULD DROP IS REFUSED
 * WHEN IT IS SENT (ADR 0022). The 1.3 KB is the check at submission and three refusals
 * in the node's own words (below the base fee, a sender that holds code, an estimate of
 * a value the sender does not have), most of it their text. Nothing was imported.
 *
 * 528.4 -> 529.4 KB raw / 161.1 -> 161.5 KB gzip, THE QUEUE OF A NODE THAT DOES NOT
 * MINE AT ONCE (ADR 0022): a timer leaves out what cannot run, and estimates run the
 * queue first. The 1 KB is `runQueued` and `afterQueued`. Nothing was imported.
 *
 * 527.9 -> 528.4 KB raw / 160.9 -> 161.1 KB gzip, ONLY THE HEAD KEEPS ITS `Block`:
 * the other blocks are rebuilt from their header record when a read needs one
 * (`blockOf`), and `hex` builds its string in one piece, so that a stored hash costs
 * its characters and not the chain of its appends. A mined block went from 36 KB of
 * memory to 1.2 KB. Nothing was imported.
 *
 * 455.6 -> 463.1 KB raw / 137.6 -> 140.2 KB gzip, by `persistence-log`
 * (ADR 0019): persistence saves one record per block over a base dump instead
 * of the whole dump after every block. The 7.5 KB is the log in `src/node.ts`
 * (the block and cheat records and their chain digest, the replay under each
 * block's recorded environment with its witnesses and its refusals' prose, the
 * flush, the compaction policy and the unfolded history the base dump carries)
 * and the IndexedDB adapter's log half in
 * `src/persistence.ts` (`loadLog` / `appendLog` / `compactLog`, the tagged base
 * dump, `clear`). In the CORE graph because persistence is a `createNode`
 * option and `createIndexedDBPersistence` is exported from the default entry; a
 * node without persistence runs none of it. Still zero bytes of `revm-wasm`.
 *
 * 455.4 -> 455.6 KB raw / 137.5 -> 137.6 KB gzip, by
 * `console-log-from-the-first-estimation-on-request`: the opt-in
 * `consoleLog({estimateGas: 'first'})` (ADR 0018). The 0.2 KB is the node
 * recording the estimation search's top probe and delivering its entries
 * before the estimate is returned or thrown, the `source` threaded through
 * `estimateGas` for `eth_estimateGas` and `eth_fillTransaction`, and the
 * longer construction refusal of a `consoleLog` object whose `estimateGas` is
 * neither `'none'` nor `'first'`. The decoder still stays in the subpath.
 * Still zero bytes of `revm-wasm`.
 *
 * 453.2 -> 455.4 KB raw / 136.8 -> 137.5 KB gzip, by
 * `console-log-delivered-from-transactions-and-eth-call`: `createNode`'s
 * `consoleLog` option wired through (ADR 0018). The 2.2 KB is the node's half
 * of Solidity `console.log`: `recordCallsTo` set on every mined transaction
 * and `eth_call`, the per-block buffer delivered before the `onNewHead` emit,
 * `onConsoleLog`, the never-awaited, never-failing call of the sink and the
 * subscribers, and the text of its three refusals (a `consoleLog` option that
 * is not the object `consoleLog()` returns, `onConsoleLog` on a node without
 * it, and an engine that declared `recordsCalls` and returned no
 * `recordedCalls`). The decoder, the selector table and the formatter are
 * NOT in it: `webevm/console-log` is injected and imported by type only, which
 * the metafile check below states directly. Still zero bytes of `revm-wasm`.
 *
 * 451.7 -> 453.2 KB raw / 136.3 -> 136.8 KB gzip, by
 * `the-engine-seam-records-calls-to-an-address`: the default engine records
 * the call frames into the address a request names in `recordCallsTo`
 * (ADR 0018, the groundwork for Solidity `console.log`). The 1.5 KB is
 * `recordCallsDuring` in `src/engine.ts` (a `beforeMessage` listener attached
 * only for a request that asked), its two call sites, and the text of
 * `connectEngine`'s new refusal of an engine that does not declare
 * `recordsCalls` when the node requires it, which names the engine, the
 * capability and the engine's own reason. It is in the CORE graph because the
 * default engine is. No import was added. Still zero bytes of `revm-wasm`.
 *
 * 450.5 -> 451.7 KB raw / 136.0 -> 136.3 KB gzip, by `snapshots-in-the-core`:
 * `evm_snapshot` / `evm_revert` and anvil's `anvil_snapshot` / `anvil_revert`
 * (ADR 0016's principle, applied in ADR 0017). The 1.2 KB is the four `case`
 * labels in `request`, `takeSnapshot` / `revertToSnapshot` in `src/node.ts`
 * and the two small state-manager methods a revert needs (`clearState`,
 * `replaceChangeSet`). No import was added: a snapshot is the node's own
 * `dumpState`, a revert its own `loadState`.
 *
 * 449.7 -> 450.5 KB raw / 135.7 -> 136.0 KB gzip, by
 * `hardhat-and-anvil-names-for-the-state-cheats`: the four state cheats answer
 * under Hardhat's and anvil's names too (`hardhat_setBalance`,
 * `anvil_setStorageAt`, ...; ADR 0016's principle). The 0.8 KB is the eight new
 * `case` labels in `request`, the `cheatHex` validator and the aliases' refusal
 * messages (which name the method and what it expected) in `src/node.ts`. No
 * import was added. In the CORE graph because the `evm_*` cheats they alias are.
 *
 * 448.1 -> 449.7 KB raw / 135.2 -> 135.7 KB gzip, by `block-clock-cheats`: the
 * node's clock and the time cheats that move it, under anvil's names and wire
 * shapes (`evm_setNextBlockTimestamp`, `evm_increaseTime`, `evm_mine`,
 * `anvil_mine` / `hardhat_mine`, `anvil_setBlockTimestampInterval` /
 * `anvil_removeBlockTimestampInterval`; ADR 0016). The 1.6 KB is the clock's
 * three settings and `plannedTimestamp` / `mineBlocks` in `src/node.ts`, the
 * seven `request` cases with their refusal messages (which name the method and
 * what it expected), and the quantity / later-than-head validators. No import
 * was added. In the CORE graph because every node mines blocks.
 *
 * 442.7 -> 448.1 KB raw / 133.4 -> 135.2 KB gzip, by
 * `readmit-refused-hardforks-once-the-node-can-cost-them`: the node runs Prague
 * and Osaka (`NodeOptions.hardfork`) and applies their gas rules itself, above
 * the engine seam, so the code is in `src/node.ts` and `src/intrinsic-gas.ts`:
 * the option's validation, EIP-7623's calldata floor and EIP-7825's cap in the
 * read admission, the estimate's bounds and the submit-time refusals (each with
 * its geth-worded message), a raw transaction's gas limit read off its RLP before
 * parsing, the refusal of a type-4 transaction before Prague, the EIP-7702
 * delegations a read carrying an `authorizationList` runs with, and the fork a
 * dump records and `loadState` checks. `@ethereumjs/rlp` and the EIP-7702 helpers
 * of `@ethereumjs/util` were already in the graph through `@ethereumjs/tx`. In
 * the CORE graph because every node runs a fork, and the default one is now
 * Osaka. (The same change also moved `revm-wasm` to ^0.5.0, which adds nothing
 * here.) Still zero bytes of `revm-wasm`.
 *
 * 442.6 -> 442.7 KB raw / 133.4 KB gzip (unchanged), by
 * `logs-carry-their-blocks-timestamp`: every RPC log carries `blockTimestamp`
 * (execution-apis#639). The 0.1 KB is `logToRpc` in `src/node.ts` looking up
 * the log's block for its timestamp, plus the message of the throw guarding a
 * log whose block the node lacks. No import was added. In the CORE graph
 * because every node serves logs.
 *
 * 442.3 -> 442.6 KB raw / 133.3 -> 133.4 KB gzip, by
 * `a-genesis-timestamp-option`: the new `genesisTimestamp` option pins block 0's
 * timestamp. The 0.3 KB is `validateGenesisTimestamp` in `src/node.ts` and its
 * refusal message (which names the option, its unit and an example), plus the
 * one-expression change to the genesis header. No import was added. In the CORE
 * graph because genesis is built by every node.
 *
 * 441.4 -> 442.3 KB raw / 133.0 -> 133.3 KB gzip, by
 * `trie-derived-from-the-flat-state`: trie mode (now `computeStateRoot: true`)
 * stops running on
 * `MerkleStateManager` and runs on the same flat state as every node, with a
 * Merkle-Patricia trie DERIVED from it per block (ADR 0014). The 0.9 KB is the
 * new `src/derived-trie.ts` (a full build from the flat state, the per-block
 * apply of a change set's keys, the account/storage trie shapes) importing
 * `@ethereumjs/mpt` and `@ethereumjs/rlp` directly, net of what left `src/node.ts`
 * (the `MerkleStateManager` branches, the `touchedAccounts` set and the trie-mode
 * dump). The trie library itself was already in the graph through
 * `@ethereumjs/statemanager`. In the CORE graph because the option
 * (now `computeStateRoot`) is a `createNode` option; a node without it creates
 * no trie. Still zero bytes of
 * `revm-wasm`.
 *
 * 439.9 -> 441.4 KB raw / 132.5 -> 133.0 KB gzip, by `state-history-persistence`:
 * the `stateHistory` undo log survives `dumpState` / `loadState` (and so an
 * IndexedDB reload) as the optional `history` field of the dump. The 1.5 KB is
 * in `src/node.ts`: `serializeChangeSet` / `deserializeChangeSet` (a change set
 * to and from the dump's hex form), `mergeSerializedOlderWins` and
 * `dumpHistory` (the open record folded into the head's record), and
 * `loadHistory` (the contiguous run ending at the head, truncated to the
 * loading node's window). In the CORE graph because `dumpState` / `loadState`
 * are; a node without `stateHistory` writes and reads no history. Still zero
 * bytes of `revm-wasm`.
 *
 * 439.2 -> 439.9 KB raw / 132.3 -> 132.5 KB gzip, by `historical-eth-call`:
 * with `stateHistory`, `eth_call` and `eth_estimateGas` at a block K in the
 * window EXECUTE against K's state and block environment. The 0.7 KB is in
 * `src/node.ts`: `historicalEntries` (the earliest-wins union of the undo log
 * after K, as state entries), the override path split into
 * `parseStateOverrides` / `withStateEntries` / `applyStateEntry` so both paths
 * share one apply step, and the block threaded through `evmCall` and
 * `estimateGas`. In the CORE graph for the same reason as the option itself;
 * a node without `stateHistory` never builds an entry. Still zero bytes of
 * `revm-wasm`.
 *
 * 436.3 -> 439.2 KB raw / 131.4 -> 132.3 KB gzip, by `state-history-point-reads`:
 * the opt-in `stateHistory: {blocks: N}` option, which serves `eth_getBalance`,
 * `eth_getCode`, `eth_getStorageAt` and `eth_getTransactionCount` at any of the
 * last N blocks from an undo log of sealed change sets (ADR 0013). The 2.9 KB is
 * in `src/node.ts` (option validation and its refusals, sealing and eviction in
 * `executeAndMine`, the `historicalBlock` gate split out of `requireHeadState`,
 * the per-key history lookups, and the refusal prose naming the oldest servable
 * block) plus `mergeChangeSetOlderWins`, factored out of the checkpoint commit in
 * `src/state-manager.ts`. It is in the CORE graph because the option is on
 * `createNode` for the default node; off by default, a node without
 * it seals nothing. Still zero bytes of `revm-wasm`.
 *
 * 432.0 -> 436.3 KB raw / 130.3 -> 131.4 KB gzip, by `state-change-set-capture`:
 * the node can record a per-block CHANGE SET (every account, code entry and
 * storage slot a block changed, with its value at the end of the block before),
 * the seam bounded state history and trie-from-flat-state stand on. The 4.3 KB is
 * in `src/state-manager.ts` (the per-checkpoint-level record, its commit merge,
 * the synchronous `setAccountAt` / `setCodeAt` / `removeAccountAt` writers revm
 * now commits through, the restated `putCode` / `modifyAccountFields` and the
 * bottom-level `getAccount` copy) and the few lines in `src/node.ts` that take the
 * record per block and clear it for baselines. It is in the CORE graph because
 * this IS the default node's state manager; recording is off by
 * default and costs a JS-only consumer nothing at run time
 * (`docs/spikes/state-change-set-capture/measurements.md`). Still zero bytes of
 * `revm-wasm`.
 *
 * 426.2 -> 432.0 KB raw / 128.6 -> 130.3 KB gzip, NOT RE-PINNED WHEN IT LANDED:
 * `8c2cb50` (block-pinned state reads and the request parameters the node used
 * to ignore: `requireHeadState`, `withStateOverrides`, the `eth_getLogs`
 * `blockHash` and `eth_feeHistory` `newestBlock` handling, and their refusals'
 * prose) grew the entry and left this test red on `main`. Measured and recorded
 * here by `state-change-set-capture`, which had to re-pin for its own growth
 * above and could not do so without absorbing this; see
 * `work/notes/observations/2026-09-28-bundle-size-pin-left-red-by-8c2cb50.md`.
 *
 * 424.8 -> 426.2 KB raw / 128.1 -> 128.6 KB gzip, by
 * `a-worker-node-serves-eip-1193-on-a-handed-port`: a node can SERVE its
 * EIP-1193 `request` on a `MessagePort` it is handed (`node.serveOn(port)`), so a
 * consumer in another worker uses it through `@eip-1193/over-port`'s
 * `providerOverPort` with the page relaying nothing. The 1.4 KB is
 * `@eip-1193/over-port`'s `serveProvider` (and the error serialiser it carries)
 * plus the few lines of `serveOn` in `src/node.ts`. It is in the CORE graph, and
 * so paid by a consumer who never serves a port, because `serveOn` is on
 * `SlimNode` and the main-thread node must answer it too: that is what keeps
 * `createNode()` and `createWorkerNode()` interchangeable, and the one worker
 * proxy's `Required<SlimNode>` demands the member. A dynamic `import()` inside
 * `serveOn` was measured as the alternative and is WORSE here (427.5 KB raw /
 * 129.1 KB gzip, since this config does not split chunks and pays for the
 * wrapper), so the import is static. Still zero bytes of `revm-wasm`.
 *
 * 424.7 -> 424.8 KB raw / 128.4 -> 128.1 KB gzip, by
 * `one-request-at-a-time-the-node-serialises-its-whole-public-surface`: the node
 * now serves ONE request at a time. Reads and transactions open checkpoint levels
 * on the one state manager a node owns, `commit()` merges the top level down and
 * `revert()` discards it, and neither knows who opened it, so two overlapping
 * executions destroyed each other's writes while BOTH reported success (a lost
 * nonce that then refused every later transaction from that sender, state torn at
 * a message-frame boundary, an `eth_call` committing its own `SSTORE`, two
 * transactions handed the same block number). The 0.1 KB is the whole fix: a
 * promise-chain serialisation point in `src/node.ts` (`serialise`, the `swallow`
 * that keeps the chain alive across a failed request, the five wrappers on the
 * returned node, and a coalescing interval timer). It is in the CORE graph
 * because the dispatcher is, on every engine, and a lock inside either engine
 * would have covered only half of it. Note the gzip bound moved DOWN while raw
 * moved up: both are the measured numbers from a fresh build, and the change
 * deletes as well as adds (`persistIfNeeded` and the `mine` wrapper both got
 * smaller). It buys every consumer, JS-only included, the property a receipt is
 * supposed to have: if it is not reverted, the state moved, and it moved
 * CONSISTENTLY. See
 * `docs/adr/0012-one-request-at-a-time-the-node-serialises-its-whole-public-surface.md`.
 * Still zero bytes of `revm-wasm`.
 *
 * 422.5 -> 424.7 KB raw / 127.6 -> 128.4 KB gzip, by
 * `estimategas-returns-a-gas-limit-not-the-gas-consumed`: `eth_estimateGas` no
 * longer reports what a request CONSUMES, it SEARCHES for the smallest gas limit
 * the request succeeds at, because EIP-150's 63/64 rule makes consumption an
 * unusable limit for anything that calls out or creates (a deployment through the
 * standard CREATE2 factory mined `status: 0x0` at an estimate-sized limit). The
 * 2.2 KB is the search itself in `src/node.ts` (an upper-bound run, a
 * short-circuit probe at consumption, then a bracket-and-bisect loop), the
 * `Error(string)` revert-reason decoder that puts WHY into the failure, and the
 * prose of the two refusals it can now throw. It is in the CORE graph because
 * `eth_estimateGas` is, and it is the feature twice over: every consumer,
 * JS-only included, gets a number their transaction survives, and a request that
 * cannot succeed at any limit gets an error instead of one that cannot. Still
 * zero bytes of `revm-wasm`.
 *
 * (Pinned at 424.0 in that change and corrected to 424.7 immediately after, when
 * CI failed on it: the pin had been measured against a `dist/` predating the same
 * change's review round — the -32000 "gas required exceeds allowance" branch and
 * the revert-decoder's ABI head check, 0.7 KB of the 2.2. See the note on the
 * constant itself, which now says how to avoid repeating it.)
 *
 * 422.0 -> 422.5 KB raw / 127.4 -> 127.6 KB gzip, by
 * `the-rpc-block-and-the-evm-disagree-about-coinbase-and-prevrandao`: the RPC
 * block now reports the block the EVM actually ran. `miner` and `mixHash` are the
 * block's real coinbase and prevRandao instead of a constant zero and an absent
 * field, and `logsBloom` is the OR of the block's receipt blooms instead of 256
 * hard-coded zero bytes, so pre-filtering blocks by the header bloom stops
 * silently finding nothing. The 0.5 KB is `bloomOfReceipts` in `src/node.ts` (the
 * OR loop, reached from `storeBlock` and again from `loadState` to rebuild the
 * bloom of a dump too old to carry one), the three fields on the way into
 * `SerializedBlock` and out through `blockToRpc`, and the coinbase/mixHash
 * restoration in `loadState` — which is not cosmetic: `eth_call` executes against
 * the STORED block object, so before it a reloaded node handed contracts a zero
 * COINBASE / PREVRANDAO while its own mined blocks used the configured ones. It is
 * in the CORE graph because block construction and the RPC layer are the node's on
 * every engine, and it buys every consumer, JS-only included, a block that says
 * what it ran. Still zero bytes of `revm-wasm`.
 *
 * 421.9 -> 422.0 KB raw (gzip unchanged at 127.4), by
 * `prune-bottom-overlay-tombstones-and-align-the-quoted-speedup`: the BOTTOM
 * storage overlay now keeps no tombstones. One hides the slots overlays BELOW it
 * hold, and the bottom has none below, so the entry hid nothing and nothing ever
 * removed it — while `@ethereumjs/evm` calls `clearStorage` on every contract
 * creation, so a long-lived in-browser node kept one packed address key per
 * CREATE ever executed and re-walked all of them in `liveStorage()`, i.e. in
 * every `dumpState`. The 0.1 KB is two depth tests in `src/state-manager.ts`,
 * one in `commit()` and one in `clearStorageAt()` (the site the revm engine
 * reaches, since it commits through synchronous callbacks with no checkpoint
 * open). It is in the CORE graph for the same reason the four `state-manager.ts`
 * re-pins below are, and it buys that same default consumer a `'none'`-mode node
 * whose memory does not grow with the number of contracts it has ever created.
 * Still zero bytes of `revm-wasm`.
 *
 * 421.1 -> 421.9 KB raw / 127.1 -> 127.4 KB gzip, by
 * `revm-state-store-packed-storage-keys`: the default node's storage key is
 * now PACKED (two bytes per UTF-16 code unit) instead of `0x`-hex, which takes a
 * cold revm storage access from 1.31-1.33 µs to 0.36-0.39 µs
 * (`docs/spikes/revm-state-store-packed-storage-keys/measurements.md`). The 0.8
 * KB is `src/storage-keys.ts`: two unrolled encoders (10 and 16 `String.fromCharCode`
 * arguments, which is most of the bytes), the inverse pair `liveStorage()` uses to
 * keep `dumpState` in hex, and a 256-entry hex table. It is in the CORE graph for
 * the same reason the three `state-manager.ts` re-pins below are — this IS the
 * default state manager's key format, so the async `putStorage` the DEFAULT engine
 * drives builds keys with it too, and it must be the SAME module the revm store
 * uses or the two routes into a slot could disagree silently. The JS-only consumer
 * pays 0.8 KB and gets a slightly cheaper `getStorage`; the revm consumer gets the
 * 3.4x. Still zero bytes of `revm-wasm`.
 *
 * 420.0 -> 421.1 KB raw / 126.7 -> 127.1 KB gzip, by
 * `sender-recovery-uses-the-engines-ecrecover`: in `senderMode:'recover'`, the
 * node now derives the sender with the ENGINE's `ecrecover` when the installed
 * engine offers one (`webevm/revm` does — the `0x01` precompile's own
 * secp256k1, already in the wasm module), and with `tx.getSenderAddress()` when it
 * does not. The 1.1 KB is `src/sender-recovery.ts`: the message hash, EIP-2's
 * low-`s` rule, the wire `v` -> 0/1 recovery id conversion, and the refusals for
 * each. It is in the CORE graph because deciding WHO SENT A TRANSACTION is the
 * node's on every engine — an engine is lent the curve step and never the
 * decision (`Engine.ecrecover` in `src/types.ts`) — and because a JS-only consumer
 * reaches the same module the moment they pass an engine that has one. What it
 * buys is 2.0 -> 0.66 ms per isolated transaction on a revm-backed node, ~3.0x,
 * with the recover-versus-trusted gap narrowing from ~6.2x to ~2.8x
 * (`docs/spikes/sender-recovery-uses-the-engines-ecrecover/measurements.md`).
 * Still zero bytes of `revm-wasm`.
 *
 * 419.7 -> 420.0 KB raw / 126.6 -> 126.7 KB gzip, by
 * `eip-2930-access-lists-are-charged-and-warmed`: `eth_estimateGas` now charges a
 * request's EIP-2930 access list (2,400 per address, 1,900 per storage key), as
 * geth does. It had ignored the field, so it answered 21,000 for a type-1
 * transaction whose intrinsic floor is 27,200 while the node's own intrinsic-gas
 * refusal was telling callers that `eth_estimateGas` reports what a transaction
 * needs: the node refused the number it had just recommended
 * (`docs/spikes/eip-2930-access-lists-are-charged-and-warmed/measurements.md`).
 * The 0.3 KB is the new `accessListGas` in `src/intrinsic-gas.ts` (a loop over the
 * request's entries), one term at the `eth_estimateGas` case, and the clause the
 * refusal gained. It is in the CORE graph because `eth_estimateGas` is, it is paid
 * by every consumer including the JS-only one, and it buys them an estimate their
 * client can use as a gas limit without being refused. Still zero bytes of
 * `revm-wasm`.
 *
 * 417.9 -> 419.7 KB raw / 126.0 -> 126.6 KB gzip, by
 * `replayed-and-invalid-transactions-are-rejected-as-the-nodes-own-errors`: the
 * node now REFUSES a replayed nonce, a nonce it will never reach, a transaction
 * the sender cannot afford and a gas limit below intrinsic gas ITSELF, above the
 * seam, instead of letting whichever EVM is installed answer in its own words
 * (`Transaction(NonceTooLow { tx: 0, state: 1 })` on revm; the same rejection
 * plus a dump of the whole block on `@ethereumjs/vm`). The 1.8 KB is those four
 * refusals' prose in `src/node.ts` — the cause in geth's vocabulary, the numbers
 * behind it, and what to do about it — plus the three-line checks that produce
 * them. Prose in the core bundle, paid by every consumer including the JS-only
 * one, and it IS the feature, exactly as in the block-gas-limit re-pin below:
 * the alternative is a wasm-shaped string reaching a client. Still zero bytes of
 * `revm-wasm`.
 *
 * 417.8 -> 417.9 KB raw (gzip unchanged at 126.0), by
 * `revm-write-callbacks-reproduce-the-post-state`:
 * `OverlayStorageStateManager.deleteAccount` now clears the account's storage as
 * well, so a `SELFDESTRUCT` (or an EIP-161 empty-account clearing) on
 * the default node stops leaving a dead contract's slots readable at its
 * address. The 0.1 KB is a two-line override; it is in the CORE graph for the
 * same reason the two `state-manager.ts` re-pins below are (this IS the default
 * state manager for the default node, i.e. every consumer who passes no
 * options), and it buys that consumer post-state that agrees with a trie and with
 * the revm engine instead of disagreeing with both
 * (`docs/adr/0007-...`, amended 2026-08-10). Still zero bytes of `revm-wasm`.
 *
 * 417.2 -> 417.8 KB raw / 125.7 -> 126.0 KB gzip, by
 * `the-block-gas-limit-relaxation-diverges-by-engine`: the node now REFUSES a
 * transaction whose gas limit exceeds the block's, in its own words, instead of
 * telling `@ethereumjs/vm` to skip that check (the relaxation the revm engine
 * could not reproduce while committing, so the two engines answered differently).
 * The 0.6 KB is almost entirely that refusal's prose in `src/node.ts`: it names
 * the transaction's gas limit, the block gas limit it exceeded and
 * `blockGasLimit` as the knob that raises it, because neither EVM's own error
 * carries a number or knows the node option exists. Prose in the core bundle,
 * paid by every consumer including the JS-only one, and it IS the feature, for
 * the same reason the engine-refusal re-pin below was. Still zero bytes of
 * `revm-wasm`.
 *
 * 417.1 -> 417.2 KB raw (gzip unchanged at 125.7), by
 * `revm-executes-the-first-transaction-with-commit`: `Engine.transact` became
 * REQUIRED, so `src/engine.ts` lost the `transacts()` capability test and the
 * `TransactingEngine` type while `connectEngine` gained the refusal that replaces
 * them, and `src/node.ts` lost its `transacts(engine) ? engine : defaultEngine`
 * fallback. The 0.1 KB is net: deleted code minus a longer refusal message, which
 * is prose in the core bundle and is the feature (a node now runs ONE EVM, so
 * `node.engine` names the engine that answered its reads AND executed its
 * transactions). `src/state-manager.ts`'s two new synchronous storage-write
 * accessors are in the same graph and are a few lines each. Still zero bytes of
 * `revm-wasm`.
 *
 * 416.3 -> 417.1 KB raw / 125.4 -> 125.7 KB gzip, by
 * `re-widen-the-engine-seam-to-cover-transactions`: the engine seam widened from
 * reads to reads AND transactions, so `src/engine.ts` now also holds the default
 * engine's transaction operation (the `runTx` call the node used to make inline,
 * its result mapped into the seam's neutral `TransactionResult`, and the
 * legacy-safe `effectiveGasPrice` that moved down from `node.ts`) plus one more
 * construction refusal (an engine whose `transact` is present but is not a
 * function). The 0.8 KB is that mapping and that prose; the `runTx` import itself
 * is not new to the graph, because `node.ts` already had it. It is paid by every
 * consumer including the JS-only one, and it buys them the seam a second EVM plugs
 * into. Still zero bytes of `revm-wasm`.
 *
 * 413.7 -> 416.3 KB raw / 124.6 -> 125.4 KB gzip, by
 * `re-layer-storage-as-per-account-maps-with-per-frame-diffs`:
 * `src/state-manager.ts` re-layers the default node's storage as per-account maps
 * with per-checkpoint OVERLAYS, so a checkpoint stops copying the whole storage
 * map (four transactions at 100,000 slots: 18-28x across two runs, and FLAT in
 * state size — ~12 ms whether state holds 1,000 slots or 100,000). Read the
 * FLATNESS rather than either ratio: the 100,000-slot cell is the
 * allocation-heaviest in the file and moves tens of percent between runs, which
 * is why ADR 0009, the changeset and
 * `docs/spikes/re-layer-storage-as-per-account-maps-with-per-frame-diffs/measurements.md`
 * all quote the range and say in as many words not to quote the single cell. The
 * 2.6 KB is the overlay walk, the commit merge, the two synchronous accessors the
 * revm store and `dumpState` read through, and the error text for the retired
 * flat `storageStack`. It has to be in the CORE graph for the same reason the
 * previous re-pin did: this IS the default node's state manager,
 * which is every consumer who passes no options — and the growth buys that same
 * consumer that flatness. Still zero bytes of `revm-wasm`.
 *
 * 413.5 -> 413.7 KB raw (gzip unchanged at 124.6), by the `clearStorage` fix:
 * `src/state-manager.ts` subclasses `SimpleStateManager` to implement the
 * `clearStorage(address)` that `@ethereumjs/statemanager@10.1.2` ships as an empty
 * no-op, so a contract created at an address that already held storage no longer
 * inherits it. 0.2 KB, and it is a loop over the storage map plus its comment. It
 * has to be in the CORE graph because it is the default state manager for
 * the default node, which is every consumer who passes no options. Still zero
 * bytes of `revm-wasm`.
 *
 * `engine-seam-docs-and-honest-edges`: 412.4 -> 413.5 KB
 * raw / 124.1 -> 124.6 KB gzip. The 1.1 KB is the text of the node's engine
 * refusals (`connectEngine` in `src/engine.ts`: a bad engine object, and an
 * engine whose `connect` throws, both fail construction rather than silently
 * falling back to the default engine). It is prose in the core bundle, paid by
 * every consumer including the JS-only one, and it is the feature: an error that
 * does not say what happened is the thing that change exists to remove. Still
 * zero bytes of `revm-wasm`.
 *
 * `@ethereumjs` 10.1 -> 10.2 (2026-12-22): 463.1 -> 527.9 KB raw / 140.2 ->
 * 160.9 KB gzip. All but 0.1 KB of it is upstream, spread over its packages and the
 * `@noble` ones it uses (the largest single item is evm's opt-in binary
 * interpreter, about 20 KB raw, which the node never turns on and which cannot be
 * tree-shaken, `evm.js` importing it statically). The 0.1 KB is the state
 * manager refusing an unbalanced commit or revert. Still zero bytes of any wasm engine.
 *
 * A revert after a save that failed is saved: 546.3 -> 546.4 KB raw, all `node.ts`.
 *
 * Mining turned on and off, and a queue that mines what can run (ADR 0027): 546.3 ->
 * 547.8 KB raw. All of it is `node.ts`.
 *
 * Raw bytes are esbuild-deterministic, so that bound is exact. The gzip bound
 * carries 1% of slack because the zlib shipped with different Node builds does
 * not compress byte-identically, which is noise rather than growth.
 *
 * MEASURE IT AGAINST A FRESH BUILD, and this is a trap that has already been
 * sprung once. The entry below is `import {createNode} from 'webevm'`,
 * which resolves through the package's `exports` map to **`dist/`** — not `src/`.
 * So a `src` change that has not been rebuilt is INVISIBLE here, and re-pinning
 * against a stale `dist` pins a number CI will not reproduce (it builds first).
 * That is exactly what happened to the 424.0 pin below: it was measured after
 * the estimate-gas search landed but before that change's review round, and CI
 * read 424.7. Run `pnpm build` before trusting this test, which is why the repo's
 * `verify` is `format:check && build && test`, in that order.
 */
const DEFAULT_ENTRY_BASELINE = {rawKB: 547.8, gzipKB: 168.8};
const GZIP_SLACK = 1.01;

// Build + serve once for the whole file (the cut contains all backends).
let prebuilt: {outdir: string; serverUrl: string};
let closeServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
	const outdir = await mkdtemp(join(tmpdir(), 'evm-harness-'));
	await buildBundle({
		cut,
		outdir,
		nodePolyfills: ['buffer', 'process', 'global'],
	});
	// The backend fetches the module at runtime, so the .wasm has to sit next to
	// the bundle in the served directory.
	await copyFile(revmWasmPath, join(outdir, 'revm.wasm'));
	await copyFile(evm2WasmPath, join(outdir, 'evm2.wasm'));
	const srv = await startServer({root: outdir, coi: false});
	prebuilt = {outdir, serverUrl: srv.url};
	closeServer = srv.close;
});

test.afterAll(async () => {
	if (closeServer) await closeServer();
});

for (const backend of BACKENDS) {
	test(`backend ${backend}: deploy + ${TX_COUNT} state transitions + read + compute`, async ({
		page,
	}) => {
		const h = await mountHarness(page, {cut, coi: false, prebuilt});
		const r = await h.run({
			phase: 'once',
			params: {
				backend,
				txCount: TX_COUNT,
				sumTo: SUM_TO,
				keccakIters: KECCAK_ITERS,
				frameCalls: FRAME_CALLS,
				repeat: 7,
			},
		});

		console.log(`\n[${backend}] errors:`, r.errors);
		console.log(`[${backend}] results:`, JSON.stringify(r.results));
		console.log(`[${backend}] timings:`, JSON.stringify(r.timings));

		expect(r.errors).toEqual([]);
		expect(r.results.finalNumber).toBe(String(TX_COUNT));
		expect(r.results.computeResult).toBe(String(EXPECTED_SUM));

		// keccak256 chain result must be a 32-byte hash and IDENTICAL across all
		// backends (they all run the same EVM spec — divergence = a real bug).
		const keccak = r.results.keccakResult as string;
		expect(keccak).toMatch(/^0x[0-9a-f]{64}$/);
		if (keccakReference === undefined) keccakReference = keccak;
		else expect(keccak).toBe(keccakReference);

		// GAS EQUALITY across backends — the interpreter-swap gate (see gasReference).
		// Backends that don't expose execution gas simply skip; those that do must all
		// agree, exactly, for every probed call.
		for (const key of ['computeGas', 'keccakGas', 'readGas'] as const) {
			const got = r.results[key] as string | undefined;
			if (got === undefined) continue;
			expect(BigInt(got) > 0n).toBe(true);
			if (gasReference[key] === undefined) gasReference[key] = got;
			else
				expect(
					`${key}=${got}`,
					`backend ${backend} charged different gas for ${key} than the first backend — ` +
						`the engines disagree on the spec, which is a state-fork risk`,
				).toBe(`${key}=${gasReference[key]}`);
		}

		// NOTE: webevm's own honesty/correctness/conformance assertions
		// live in the library package's test suite (slim-node-checks, conformance,
		// statetest, viem-surface, persistence-reload). This benchmark only measures
		// the cross-backend perf + asserts keccak-chain equality above.

		const t = Object.fromEntries(r.timings.map((x) => [x.label, x.ms]));
		collected.push({
			backend,
			...t,
			framePerCallMs: t.frame != null ? t.frame / FRAME_CALLS : undefined,
			frameFitsIn60fps:
				t.frame != null ? t.frame <= FRAME_BUDGET_MS : undefined,
			computeMGasPerSec: r.results.computeMGasPerSec,
			keccakMGasPerSec: r.results.keccakMGasPerSec,
			computeGas: r.results.computeGas,
			keccakGas: r.results.keccakGas,
			keccakResult: r.results.keccakResult,
			legacyTxReceiptBite: r.results.legacyTxReceiptBite,
		});

		await h.dispose();
	});
}

// EVERY backend must actually RUN. A backend that silently drops out takes its
// gas row out of the gate above without failing anything, which is how a gate
// quietly stops being one. The revm row used to skip whenever its wasm was not
// vendored on the machine; it is an ordinary npm dependency now, so nothing here
// is conditional and this test says so out loud.
test('every backend contributed to the gate', () => {
	expect(collected.map((c) => c.backend)).toEqual([...BACKENDS]);
	const revm = collected.find((c) => c.backend === 'revm');
	expect(revm?.computeGas).toBe(gasReference.computeGas);
	expect(revm?.keccakGas).toBe(gasReference.keccakGas);
	expect(revm?.keccakResult).toBe(keccakReference);

	// THE NODE ON REVM is an ordinary backend under the same gate, and named
	// explicitly here for the same reason the raw `revm` row is: a swapped
	// interpreter is exactly the change this gate exists to catch, and the row it
	// runs in must not be able to drop out quietly. Its gas is compared against
	// the JS node and raw revm alike — they all sit in `gasReference`.
	const onRevm = collected.find((c) => c.backend === 'webevm-revm-engine');
	const jsNode = collected.find((c) => c.backend === 'webevm');
	expect(onRevm?.computeGas).toBe(gasReference.computeGas);
	expect(onRevm?.keccakGas).toBe(gasReference.keccakGas);
	expect(onRevm?.keccakResult).toBe(keccakReference);
	// ...stated the other way round too, because THIS is the pair a consumer
	// switches between with one option: the node on revm and the node on
	// @ethereumjs/evm must charge identical gas, or the swap forks a replay.
	expect(onRevm?.computeGas).toBe(jsNode?.computeGas);
	expect(onRevm?.keccakGas).toBe(jsNode?.keccakGas);
	expect(onRevm?.computeGas).toBe(revm?.computeGas);
	expect(onRevm?.keccakGas).toBe(revm?.keccakGas);
	expect(onRevm?.keccakResult).toBe(jsNode?.keccakResult);

	// evm2, the same way: raw, and under the node.
	for (const backend of ['evm2', 'webevm-evm2-engine']) {
		const row = collected.find((c) => c.backend === backend);
		expect(row?.computeGas).toBe(gasReference.computeGas);
		expect(row?.keccakGas).toBe(gasReference.keccakGas);
		expect(row?.keccakResult).toBe(keccakReference);
	}
});

test('bundle size per backend (raw + gzip)', async () => {
	const bufferEntry = require.resolve('buffer/');
	const sizes: Record<string, {rawKB: number; gzipKB: number}> = {};
	// The default entry's module graph, kept for the "revm is not in it" check.
	let defaultEntryInputs: string[] = [];
	for (const backend of BACKENDS) {
		// the trusted/fabricated rows are the SAME entry point as
		// 'webevm' (only a node option and the send path differ), so they
		// add no bytes and need no separate size entry. The revm-engine row DOES
		// import a second entry point (`webevm/revm`), but what it costs
		// is the `.wasm` — already weighed in its own row below, and fetched at
		// runtime, which esbuild cannot weigh anyway.
		if (backend.startsWith('webevm-')) continue;
		// revm's and evm2's cost is the .wasm itself, reported separately below; esbuild cannot
		// weigh a module that is fetched at runtime.
		if (backend === 'revm' || backend === 'evm2') continue;
		const entry =
			backend === 'tevm'
				? `import {makeTevmBackend} from '${resolve(here, './helpers/backend-tevm.ts')}'; console.log(makeTevmBackend);`
				: backend === 'ethereumjs-default'
					? `import {makeEthereumjsDefaultBackend} from '${resolve(here, './helpers/backend-ethereumjs.ts')}'; console.log(makeEthereumjsDefaultBackend);`
					: backend === 'webevm'
						? `import {createNode} from 'webevm'; console.log(createNode);`
						: `import {makeEthereumjsTunedBackend} from '${resolve(here, './helpers/backend-ethereumjs.ts')}'; console.log(makeEthereumjsTunedBackend);`;
		const out = await esbuild.build({
			stdin: {contents: entry, resolveDir: here, loader: 'ts'},
			bundle: true,
			format: 'esm',
			target: 'es2022',
			platform: 'browser',
			minify: true,
			write: false,
			plugins: [
				{
					name: 'buf',
					setup(b) {
						b.onResolve({filter: /^(node:)?buffer$/}, () => ({
							path: bufferEntry,
						}));
						b.onResolve({filter: /^(node:)?process$/}, () => ({
							path: 'p',
							namespace: 's',
						}));
						b.onLoad({filter: /^p$/, namespace: 's'}, () => ({
							contents: 'export default {env:{},browser:true};',
							loader: 'js',
						}));
					},
				},
			],
			define: {global: 'globalThis'},
			metafile: true,
		});
		if (backend === 'webevm')
			defaultEntryInputs = Object.keys(out.metafile.inputs);
		const raw = out.outputFiles[0].contents;
		const gz = gzipSync(raw);
		sizes[backend] = {
			rawKB: +(raw.byteLength / 1024).toFixed(1),
			gzipKB: +(gz.byteLength / 1024).toFixed(1),
		};
	}
	for (const [engine, path] of [
		['revm', revmWasmPath],
		['evm2', evm2WasmPath],
	]) {
		const wasm = await readFile(path);
		const size = {
			rawKB: +(wasm.byteLength / 1024).toFixed(1),
			gzipKB: +(gzipSync(wasm).byteLength / 1024).toFixed(1),
		};
		expect(size.rawKB).toBeGreaterThan(0);
		sizes[`${engine} (wasm module only)`] = size;
	}

	console.log('\n=== bundle sizes ===\n', JSON.stringify(sizes, null, 2));

	// THE DEFAULT ENTRY HAS NOT GROWN. `webevm/revm` is a separate
	// entry point and the core references only the `Engine` TYPE (erased at
	// build time), so a consumer who does not opt in ships exactly what they
	// shipped before revm existed.
	expect(
		sizes['webevm'].rawKB,
		`the default entry point grew to ${sizes['webevm'].rawKB} KB raw (baseline ${DEFAULT_ENTRY_BASELINE.rawKB} KB) — ` +
			'either something was imported into the core graph, or the growth is intended and this baseline must be re-pinned in the same change',
	).toBeLessThanOrEqual(DEFAULT_ENTRY_BASELINE.rawKB);
	expect(sizes['webevm'].gzipKB).toBeLessThanOrEqual(
		DEFAULT_ENTRY_BASELINE.gzipKB * GZIP_SLACK,
	);
	// ...and no wasm engine is in its dependency graph AT ALL. The size bound alone
	// would not catch a small accidental import; this names the thing.
	const wasmEngineInputs = defaultEntryInputs.filter((p) =>
		// The packages, and webevm's own modules over them: those import the loader
		// by TYPE only, so its name alone would not give them away.
		/revm-wasm|evm2-wasm|evm-wasm-loader|\/(revm|evm2|wasm-engine|revm-state-store)\.(js|ts)$/.test(
			p,
		),
	);
	expect(
		wasmEngineInputs,
		"a wasm engine reached the default entry point's module graph; it belongs to the `webevm/revm` and `webevm/evm2` subpaths only",
	).toEqual([]);
	// ...and neither is `webevm/console-log`'s code: the core takes the object
	// `consoleLog()` returns and imports the subpath by TYPE only (ADR 0018).
	const consoleLogInputs = defaultEntryInputs.filter((p) =>
		/console-log(-decoder)?\.(js|ts)$/.test(p),
	);
	expect(
		consoleLogInputs,
		"`webevm/console-log` reached the default entry point's module graph; the core imports it by type only",
	).toEqual([]);
	expect(defaultEntryInputs.length).toBeGreaterThan(0);
	console.log(
		'\n=== collected timings ===\n',
		JSON.stringify(collected, null, 2),
	);

	// Throughput table. MGas/s is the backend-independent unit: comparable across
	// engines AND to published evmone/revm/geth figures, unlike wall-clock ms which
	// only means something for this exact contract.
	console.log('\n=== interpreter throughput + frame budget ===');
	console.log(
		'backend'.padEnd(20) +
			'compute'.padStart(14) +
			'keccak'.padStart(14) +
			'frame/call'.padStart(13) +
			'floor/call'.padStart(13) +
			'  60fps?',
	);
	for (const c of collected) {
		const n = (v: unknown, d = 2) =>
			typeof v === 'number' ? v.toFixed(d) : String(v ?? '-');
		console.log(
			String(c.backend).padEnd(20) +
				`${n(c.computeMGasPerSec)} MGas/s`.padStart(14) +
				`${n(c.keccakMGasPerSec)} MGas/s`.padStart(14) +
				`${n(c.framePerCallMs, 3)} ms`.padStart(13) +
				`${n(c.floor, 3)} ms`.padStart(13) +
				`  ${c.frameFitsIn60fps ? 'yes' : 'NO'}`,
		);
	}
	console.log(
		`\nframe = ${FRAME_CALLS} small view reads back to back; 60fps budget = ${FRAME_BUDGET_MS} ms/frame`,
	);

	// THE FRAME NUMBER THE README CITES, spelled out rather than left to be read
	// off the table above. The figures this whole feature is justified by were
	// measured on RAW backends; what a consumer actually gets is the `embedded-
	// eth-node-revm-engine` row, because the node's own dispatch overhead becomes
	// the dominant term once the interpreter stops being it.
	//
	// REPORTED, NOT ASSERTED. Timing rows are load-sensitive, this suite runs on a
	// shared runner, and WebKit clamps `performance.now()` to 1 ms. Only gas
	// equality, keccak equality and the scenario results are assertions here.
	console.log(
		'\n=== frame budget: the number to cite (REPORTED, not asserted) ===',
	);
	for (const key of ['webevm', 'webevm-revm-engine', 'revm'] as const) {
		const c = collected.find((x) => x.backend === key);
		const ms = typeof c?.frame === 'number' ? c.frame : undefined;
		console.log(
			`${key.padEnd(32)}${ms === undefined ? '     -' : ms.toFixed(1).padStart(6)} ms / ${FRAME_BUDGET_MS} ms` +
				(ms === undefined
					? ''
					: `  (${((ms / FRAME_BUDGET_MS) * 100).toFixed(0)}% of the frame budget)`),
		);
	}
});

// THE computeStateRoot ROWS CHARGE WHAT THEIR PLAIN SIBLINGS CHARGE. Already
// implied by the per-backend gate above; stated pairwise because this is the pair
// a consumer switches between with one option, and a root that changed gas would
// mean the trie had leaked into execution.
test('computeStateRoot rows charge the same gas as their plain rows', () => {
	for (const [plain, withRoot] of [
		['webevm', 'webevm-computestateroot'],
		['webevm-revm-engine', 'webevm-revm-engine-computestateroot'],
	] as const) {
		const a = collected.find((c) => c.backend === plain);
		const b = collected.find((c) => c.backend === withRoot);
		expect(b?.computeGas).toBe(a?.computeGas);
		expect(b?.keccakGas).toBe(a?.keccakGas);
		expect(b?.keccakResult).toBe(a?.keccakResult);
	}
});

for (const engine of ['default', 'revm'] as const) {
	test(`computeStateRoot root update vs slots changed per block (${engine} engine)`, async ({
		page,
	}) => {
		const h = await mountHarness(page, {cut, coi: false, prebuilt});
		const r = await h.run({
			phase: 'once',
			params: {
				scenario: 'root-update',
				engine,
				sizes: ROOT_UPDATE_SIZES,
				warmupBlocks: 3,
				measuredBlocks: 9,
			},
		});
		console.log(`\n[root-update ${engine}] errors:`, r.errors);
		console.log(`[root-update ${engine}] results:`, JSON.stringify(r.results));
		expect(r.errors).toEqual([]);
		// The root node really computed a root, and both nodes ended in the same
		// state: the measurement compared like with like.
		const stateRoot = r.results.lastBlockStateRoot as string;
		expect(stateRoot).toMatch(/^0x[0-9a-f]{64}$/);
		expect(stateRoot).not.toBe(`0x${'0'.repeat(64)}`);
		expect(r.results.rootLastSlot).toBe(r.results.plainLastSlot);
		const rows = r.results.rows as Record<string, unknown>[];
		expect(rows.map((x) => x.slots)).toEqual(ROOT_UPDATE_SIZES);
		rootUpdateRows.push(...rows);
		await h.dispose();
	});
}

// THE COST OF computeStateRoot, spelled out. REPORTED, NOT ASSERTED, for the
// same reason as the frame table: timings are load-sensitive and WebKit clamps
// `performance.now()` to 1 ms. The README's state-root section cites these, via
// docs/spikes/computestateroot-cost-benchmark/measurements.md.
test('computeStateRoot cost (REPORTED, not asserted)', () => {
	const n = (v: unknown, d = 2) =>
		typeof v === 'number' ? v.toFixed(d) : String(v ?? '-');
	console.log(
		'\n=== computeStateRoot: scenario rows, plain -> with root (ms, medians) ===',
	);
	console.log(
		'engine'.padEnd(10) +
			['coldStart', 'deploy', 'callAvg', 'read', 'frame']
				.map((k) => k.padStart(22))
				.join(''),
	);
	for (const [engine, plain, withRoot] of [
		['default', 'webevm', 'webevm-computestateroot'],
		['revm', 'webevm-revm-engine', 'webevm-revm-engine-computestateroot'],
	] as const) {
		const a = collected.find((c) => c.backend === plain) ?? {};
		const b = collected.find((c) => c.backend === withRoot) ?? {};
		console.log(
			engine.padEnd(10) +
				(['coldStart', 'deploy', 'callAvg', 'read', 'frame'] as const)
					.map((k) => `${n(a[k])} -> ${n(b[k])}`.padStart(22))
					.join(''),
		);
	}
	console.log(
		'(callAvg is per transaction AND per block: auto-mine, one tx per block, one slot changed)',
	);
	console.log(
		'\n=== computeStateRoot: root update vs slots changed per block ===',
	);
	console.log(
		'engine'.padEnd(10) +
			'slots'.padStart(7) +
			'plain block'.padStart(14) +
			'root block'.padStart(13) +
			'delta'.padStart(10) +
			'us/slot'.padStart(10) +
			'getStateRoot med/mean'.padStart(24),
	);
	for (const row of rootUpdateRows) {
		console.log(
			String(row.engine).padEnd(10) +
				String(row.slots).padStart(7) +
				`${n(row.plainBlockMs)} ms`.padStart(14) +
				`${n(row.rootBlockMs)} ms`.padStart(13) +
				`${n(row.deltaMs)} ms`.padStart(10) +
				n(row.deltaPerSlotUs, 1).padStart(10) +
				`${n(row.cheatRootMs)} / ${n(row.cheatRootMeanMs)} ms`.padStart(24),
		);
	}
});
