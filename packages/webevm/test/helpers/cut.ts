/**
 * cut.ts — the code-under-test the playwright-browser-harness loads into a real
 * browser page for the LIBRARY's own correctness/conformance tests. It dispatches
 * on `params.mode` and returns structured `{results, timings, errors, env}`.
 *
 * Modes (one per library test):
 *   - 'slim-node-checks'   : legacy/1559 receipts, honest -32601 gaps, dump/load,
 *                            state root (none without computeStateRoot /
 *                            real root with it)
 *   - 'storage-overlay'    : the node's storage is per-account with a
 *                            per-checkpoint OVERLAY — checkpoint/commit/revert
 *                            semantics against a naive control, a randomised
 *                            differential against the flat layout the node used
 *                            to ship, and the serialised dumpState format
 *   - 'engine-seam'        : the read path runs on an ENGINE — default
 *                            @ethereumjs/evm, injected engine serves all three
 *                            read-path callers, transactions stay on the VM
 *   - 'engine-call-recording': the seam's call recording (`recordCallsTo` /
 *                            `recordedCalls`) on the default engine, driven at
 *                            the seam, and `connectEngine` enforcing the
 *                            declared `recordsCalls` capability
 *   - 'console-log'        : `webevm/console-log` with no node: the selector
 *                            table, the decoder, the formatter and the sink,
 *                            over vectors the spec encodes
 *   - 'console-log-node'   : `createNode({consoleLog})` delivers console calls
 *                            from mined transactions and `eth_call` to the sink
 *                            and to `onConsoleLog`, changing nothing about
 *                            execution, through the public surface
 *   - 'trace-failures'     : `createNode({traceFailures})` refuses the default
 *                            engine, and createWorkerNode() refuses the option
 *   - 'rpc-block'          : the RPC block and the EVM describe the SAME block
 *                            (miner / mixHash / logsBloom), on both sides of a
 *                            dumpState/loadState round trip, plus an old dump
 *   - 'concurrency'        : TWO EXECUTIONS AT ONCE must not destroy each other's
 *                            state — deterministic tick-offset scans of a read
 *                            overlapping a write, two writes overlapping, state
 *                            torn at a message-frame boundary, an `eth_call`
 *                            committing its OWN write, a non-executing read going
 *                            dirty mid-transaction, and the serialisation point
 *                            not waiting for itself
 *   - 'estimate-gas'       : `eth_estimateGas` answers with the smallest gas LIMIT
 *                            at which the request succeeds (a deployment through
 *                            the CREATE2 factory mines at it, and fails one gas
 *                            below), the common cases stay un-inflated, and what
 *                            cannot succeed at any limit is an ERROR
 *   - 'block-pinned-state' : a state read pinned to a block below the head is
 *                            REFUSED (never answered from the head), and one
 *                            pinned to the head by any reference still works
 *   - 'state-history'      : with `stateHistory: {blocks: N}`, the four point
 *                            reads at any block in the window answer as that
 *                            block did (a snapshot differential over the
 *                            change-set chain), beyond it they are refused, and
 *                            exactly N records are kept. ENGINE-PARAMETERISED
 *   - 'historical-call'    : with `stateHistory`, eth_call / eth_estimateGas at
 *                            a block K in the window execute against K's state
 *                            and block environment (consumer shape, BLOCKHASH,
 *                            reconstruction, overrides on top, purity, and an
 *                            execution differential). ENGINE-PARAMETERISED
 *   - 'state-history-persistence': the undo log survives dumpState /
 *                            loadState (same answers at every K after a load,
 *                            old dumps, a changed window, a node without the
 *                            option). ENGINE-PARAMETERISED
 *   - 'rpc-params'         : parameters that used to be IGNORED are honoured or
 *                            refused: eth_call/eth_estimateGas state overrides
 *                            (in 'none' AND 'trie' mode), eth_getLogs blockHash,
 *                            eth_feeHistory newestBlock
 *
 * `webevm/revm` has its OWN cut (./cut-revm.ts), because its bundle
 * carries the revm `.wasm` asset and no other spec should pay for it.
 *   - 'trusted-sender'     : senderMode:'trusted' (skip ecrecover) is byte-identical
 *                            to 'recover', the cheat is absent by default, and a tx
 *                            claiming a sender its signature does not recover to
 *                            executes as the CLAIMED one. ENGINE-PARAMETERISED: the
 *                            same suite runs on revm through ./cut-revm.ts
 *   - 'conformance'        : differential vs a trie-backed @ethereumjs/vm runTx
 *   - 'statetest'          : real ethereum/tests GeneralStateTests vs trie mode
 *   - 'trie-derived'       : trie mode derives its trie from the flat state: a
 *                            dump carries storage and a reload reproduces every
 *                            root, 'none' creates no trie, history composes.
 *                            ENGINE-PARAMETERISED (revm through ./cut-revm.ts)
 *   - 'storage-collision'  : a creation over a storage-only account succeeds and
 *                            wipes it, nonce collisions are refused, in both
 *                            state modes. ENGINE-PARAMETERISED
 *   - 'viem-surface'       : a typical viem/wagmi lifecycle + method-gap report
 *   - 'genesis-cheats-perf': custom genesis + evm_set* cheats + trie-vs-none perf.
 *                            ENGINE-PARAMETERISED: the genesis + cheats halves run
 *                            on revm through ./cut-revm.ts
 *   - 'state-roundtrip'    : the cheats and dumpState/loadState ACROSS a transaction
 *                            boundary. ENGINE-PARAMETERISED: the same suite runs on
 *                            revm through ./cut-revm.ts
 *   - 'persist-reload'     : IndexedDB persistence + eth_getLogs across a reload.
 *                            ENGINE-PARAMETERISED: the same suite runs on revm
 *                            through ./cut-revm.ts
 *   - 'worker'             : the comlink Worker wrapper (same API, non-blocking)
 *   - 'engine-misuse'      : a worker module that hands `exposeNode()` an ENGINE
 *                            where the FACTORY belongs: the main thread must get
 *                            a REJECTION carrying the reason, never a promise that
 *                            never settles, and the worker must say so early too
 *   - 'node-factory'       : a worker module that creates its own node through
 *                            `exposeNode({createNode})`: the factory's node is
 *                            what the main thread drives (every member), it gets
 *                            the main thread's options with the engine merged in,
 *                            and a non-function or rejecting factory rejects the
 *                            main thread instead of hanging it
 *   - 'worker-console-log' : a worker module that enables console logging through
 *                            `exposeNode({createConsoleLog})`: entries reach a
 *                            main-thread `onConsoleLog`, the sinks run on the
 *                            worker, and a misuse rejects instead of hanging
 *   - 'serve-on-port'      : a node SERVES its EIP-1193 `request` on a handed
 *                            `MessagePort` (`node.serveOn(port)`), worker-hosted
 *                            and main-thread alike, answering a consumer in
 *                            ANOTHER worker with the page relaying nothing
 *   - 'state-history-transports': with `stateHistory`, historical reads through
 *                            a worker-hosted node and over `serveOn` ports
 *                            answer exactly as `node.request` does
 *   - 'worker-rpc-errors'  : a worker-hosted node rejects with the SAME
 *                            `RpcError` (code, message, data) as a main-thread
 *                            node, and a plain `Error` still crosses as one
 *   - 'genesis-timestamp'  : `genesisTimestamp` pins block 0's timestamp (RPC and
 *                            `TIMESTAMP`), makes two nodes created in different
 *                            seconds agree byte for byte, survives a dump/load,
 *                            reaches a worker-hosted node, and refuses a bad
 *                            value. ENGINE-PARAMETERISED (revm through
 *                            ./cut-revm.ts)
 *   - 'log-block-timestamp': every log from `eth_getLogs` and from a receipt
 *                            carries `blockTimestamp`, equal to its block's
 *                            timestamp, before and after a dump/load
 *   - 'block-clock'        : the node's clock and its time cheats
 *                            (`evm_setNextBlockTimestamp`, `evm_increaseTime`,
 *                            the block timestamp interval, `evm_mine`): what a
 *                            block is stamped with and what its transactions'
 *                            `TIMESTAMP` reads. ENGINE-PARAMETERISED (revm
 *                            through ./cut-revm.ts)
 *   - 'queued-transactions': what waits for the next block: estimates count it,
 *                            and one that cannot run costs the others nothing.
 *                            ENGINE-PARAMETERISED (revm through ./cut-revm.ts)
 *   - 'transaction-fields': a transaction's signature, lists and price in the node's
 *                            answers. ENGINE-PARAMETERISED (revm through
 *                            ./cut-revm.ts)
 *   - 'state-cheat-aliases': the state cheats under Hardhat's and anvil's names
 *                            (`hardhat_setBalance`, `anvil_setStorageAt`, ...)
 *                            have the `evm_*` cheat's effect, and viem's test
 *                            client drives them. ENGINE-PARAMETERISED (revm
 *                            through ./cut-revm.ts)
 *   - 'snapshots'          : `evm_snapshot` / `evm_revert` (and anvil's names):
 *                            ids, consumption, what a revert restores, the
 *                            clock, pending transactions, persistence and
 *                            viem's test client. ENGINE-PARAMETERISED (revm
 *                            through ./cut-revm.ts)
 *   - 'snapshot-cost'      : what a snapshot and a revert cost at a few state
 *                            sizes (the README's numbers)
 *   - 'read-purity'        : a read changes nothing a later block does: one
 *                            chain with no reads, with each read shape, and
 *                            with every read, byte for byte.
 *                            ENGINE-PARAMETERISED (revm through ./cut-revm.ts)
 *   - 'persistence-log'    : the persistence log (ADR 0019): a reload after
 *                            every kind of record, crashes at every point,
 *                            refusals, what existed before, concurrency and
 *                            the snapshot policy. ENGINE-PARAMETERISED (revm
 *                            through ./cut-revm.ts)
 *   - 'persistence-log-reload': the whole scenario across a REAL page reload.
 *                            ENGINE-PARAMETERISED
 *   - 'persistence-log-worker': the persistence log through a worker-hosted
 *                            node and a consumer's own worker module
 *   - 'persistence-cost'   : what saving costs per block, log against whole
 *                            dump, and what a reload costs against the log's
 *                            length. ENGINE-PARAMETERISED
 *
 * The cross-backend PERFORMANCE benchmark (vs raw @ethereumjs/* and tevm) lives in
 * the separate `webevm-benchmarks` package, so this library package's
 * devDependencies stay free of tevm and the benchmark toolchain.
 */
import type {
	CodeUnderTest,
	RunResult,
	Timing,
} from 'playwright-browser-harness/contract';
import {captureEnv} from 'playwright-browser-harness/contract';
import {slimNodeHonestyChecks} from './slim-node-checks.js';
import {runStorageOverlayChecks} from './storage-overlay.js';
import {runEngineSeamChecks} from './engine-seam.js';
import {runEngineCallRecordingChecks} from './engine-call-recording.js';
import {runConsoleLogChecks, type ConsoleLogParams} from './console-log.js';
import {
	runConsoleLogNodeChecks,
	type ConsoleLogNodeParams,
} from './console-log-node.js';
import {runTraceFailuresRefusals} from './trace-failures.js';
import {runRpcBlockChecks} from './rpc-block.js';
import {runEstimateGasChecks} from './estimate-gas.js';
import {runBlockPinnedStateChecks} from './block-pinned-state.js';
import {
	runStateOverrideChecks,
	runLogsAndFeeHistoryChecks,
	runPendingNonceChecks,
} from './rpc-params.js';
import {runConcurrencyChecks} from './concurrency.js';
import {
	runChangeSetChecks,
	runChangeSetStateManagerChecks,
	runRevmStoreCodeWriteChecks,
} from './change-set.js';
import {
	runStateHistoryChecks,
	runStateHistoryConstructionChecks,
} from './state-history.js';
import {runHistoricalCallChecks} from './historical-call.js';
import {runStateHistoryPersistenceChecks} from './state-history-persistence.js';
import {runStateHistoryTransportChecks} from './state-history-transports.js';
import {runWorkerRpcErrorChecks} from './worker-rpc-errors.js';
import {
	runGenesisTimestampChecks,
	runGenesisTimestampConstructionChecks,
	runGenesisTimestampWorkerChecks,
} from './genesis-timestamp.js';
import {runLogBlockTimestampChecks} from './log-block-timestamp.js';
import {runHardforkChecks, runHardforkConstructionChecks} from './hardforks.js';
import {runBlockClockChecks} from './block-clock.js';
import {runQueuedTransactionChecks} from './queued-transactions.js';
import {runTransactionFieldChecks} from './transaction-fields.js';
import {runStateCheatAliasChecks} from './state-cheat-aliases.js';
import {runSnapshotChecks} from './snapshots.js';
import {runSnapshotCost} from './snapshot-cost.js';
import {runTrustedSenderChecks} from './trusted-sender.js';
import {workerRoundtrip} from './worker-roundtrip.js';
import {driveMisusedEngineWorker, reportEarlySignal} from './engine-misuse.js';
import {runNodeFactoryChecks} from './node-factory.js';
import {runWorkerConsoleLogChecks} from './worker-console-log.js';
import {
	serveOnPortFromWorker,
	serveOnPortFromMainThread,
} from './serve-on-port.js';
import {runConformance} from './conformance.js';
import {viemSurfaceProbe} from './viem-surface.js';
import {runStateTests} from './statetest.js';
import {runTrieDerivedChecks} from './trie-derived.js';
import {runStorageCollisionChecks} from './storage-collision.js';
import {runGenesisCheatsPerf} from './genesis-cheats-perf.js';
import {runStateRoundTrip} from './state-roundtrip.js';
import {persistWrite, persistRead} from './persistence-reload.js';
import {runPersistenceLogChecks} from './persistence-log.js';
import {runReadPurityChecks} from './read-purity.js';
import {
	persistenceLogWriteBoth,
	persistenceLogReadBoth,
} from './persistence-log-reload.js';
import {runPersistenceCost} from './persistence-cost.js';
import {runPersistenceLogWorkerChecks} from './persistence-log-worker-check.js';

const cut: CodeUnderTest = {
	name: 'webevm',

	async run(ctx): Promise<RunResult> {
		const errors: string[] = [];
		const timings: Timing[] = [];
		const results: Record<string, unknown> = {};

		// slim-node-checks: legacy + 1559 receipts, honest method-not-found gaps,
		// dump/load persistence round-trip, and the state-root mode behaviour.
		if (ctx.params.mode === 'slim-node-checks') {
			try {
				results.slimNodeChecks = await slimNodeHonestyChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// storage-overlay: the node's storage representation. Correctness
		// FIRST (semantics + a randomised differential against the layout the node
		// shipped before, with the plausible wrong version kept as a control that must
		// fail them), then the readers, then the serialised dumpState format.
		if (ctx.params.mode === 'storage-overlay') {
			try {
				results.storageOverlay = await runStorageOverlayChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// engine-seam: the node's READ path (eth_call / eth_estimateGas /
		// eth_fillTransaction) runs on an injected engine, defaulting to
		// @ethereumjs/evm with its pure-read checkpoint + EIP-2929 reset intact.
		if (ctx.params.mode === 'engine-seam') {
			try {
				results.engineSeam = await runEngineSeamChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// engine-call-recording: the engine OBSERVES call frames into an address
		// (ADR 0018), and `connectEngine` refuses an engine that does not declare it
		// when recording is required.
		if (ctx.params.mode === 'engine-call-recording') {
			try {
				results.engineCallRecording = await runEngineCallRecordingChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// console-log: decoding and formatting console calls, and the sink; no
		// node involved (ADR 0018).
		if (ctx.params.mode === 'console-log') {
			try {
				results.consoleLog = await runConsoleLogChecks(
					ctx.params as unknown as ConsoleLogParams,
				);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// console-log-node: console calls delivered by the node itself, from mined
		// transactions and `eth_call` (ADR 0018).
		if (ctx.params.mode === 'console-log-node') {
			try {
				results.consoleLogNode = await runConsoleLogNodeChecks(
					ctx.params as unknown as ConsoleLogNodeParams,
				);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// trace-failures: who cannot say what ran when a read failed.
		if (ctx.params.mode === 'trace-failures') {
			try {
				results.traceFailures = await runTraceFailuresRefusals(
					String(ctx.params.workerUrl),
				);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// rpc-block: the block header a consumer READS says what the block the EVM
		// RAN actually was — coinbase, prevRandao and the logs bloom — and goes on
		// saying it after a dumpState/loadState round trip, including for a state
		// dumped by the previous version.
		if (ctx.params.mode === 'rpc-block') {
			try {
				results.rpcBlock = await runRpcBlockChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// estimate-gas: the number `eth_estimateGas` returns is a gas LIMIT that
		// works, found by re-executing the request, rather than the gas the request
		// CONSUMES — which EIP-150's 63/64 rule makes unusable for anything with a
		// sub-call or an inner create.
		if (ctx.params.mode === 'estimate-gas') {
			try {
				results.estimateGas = await runEstimateGasChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// block-pinned-state: eth_call and every other state read serve the head and
		// REFUSE a block below it, rather than ignoring the block parameter.
		if (ctx.params.mode === 'block-pinned-state') {
			try {
				results.blockPinnedState = await runBlockPinnedStateChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// rpc-params: state overrides, eth_getLogs blockHash and eth_feeHistory
		// newestBlock, each of which used to be silently ignored.
		if (ctx.params.mode === 'rpc-params') {
			try {
				results.rpcParams = {
					overridesNone: await runStateOverrideChecks(),
					overridesTrie: await runStateOverrideChecks({computeStateRoot: true}),
					logsAndFeeHistory: await runLogsAndFeeHistoryChecks(),
					pendingNonce: await runPendingNonceChecks(),
				};
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// change-set: every key a block changes is in the record the node takes for
		// it, with the value from the end of the previous block.
		if (ctx.params.mode === 'change-set') {
			try {
				results.changeSet = {
					battery: await runChangeSetChecks(),
					stateManager: await runChangeSetStateManagerChecks(),
					revmStoreCodeWrites: await runRevmStoreCodeWriteChecks(),
				};
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// state-history: point reads at a past block in the stateHistory window.
		if (ctx.params.mode === 'state-history') {
			try {
				results.stateHistory = {
					battery: await runStateHistoryChecks(),
					construction: await runStateHistoryConstructionChecks(),
				};
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// historical-call: eth_call / eth_estimateGas at a past block in the window.
		if (ctx.params.mode === 'historical-call') {
			try {
				results.historicalCall = await runHistoricalCallChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// state-history-persistence: the undo log survives dumpState / loadState.
		if (ctx.params.mode === 'state-history-persistence') {
			try {
				results.stateHistoryPersistence =
					await runStateHistoryPersistenceChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// concurrency: the node serialises its whole public surface, so two requests
		// in flight cannot pop each other's checkpoint levels off the ONE state
		// manager they share. Deterministic tick-offset scans, one fresh node per
		// offset — a test that only SOMETIMES overlaps would be worthless here.
		if (ctx.params.mode === 'concurrency') {
			try {
				results.concurrency = await runConcurrencyChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// trusted-sender: prove senderMode:'trusted' (ecrecover skipped) produces
		// receipts + post-state IDENTICAL to the authenticated 'recover' path, that
		// the cheat methods do not exist in the default mode, and that trusted mode
		// really does let a caller impersonate.
		if (ctx.params.mode === 'trusted-sender') {
			try {
				results.trustedSender = await runTrustedSenderChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		if (ctx.params.mode === 'read-purity') {
			try {
				results.readPurity = await runReadPurityChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}
		if (ctx.params.mode === 'persistence-log') {
			try {
				results.persistenceLog = await runPersistenceLogChecks({
					db: 'persistence-log-default',
					methods: ctx.params.methods as string[],
				});
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}
		if (ctx.params.mode === 'persistence-log-reload') {
			try {
				const db = 'persistence-log-reload-default';
				if (ctx.phase === 'write')
					results.write = await persistenceLogWriteBoth(db);
				else results.read = await persistenceLogReadBoth(db);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}
		if (ctx.params.mode === 'persistence-log-worker') {
			try {
				results.persistenceLogWorker = await runPersistenceLogWorkerChecks(
					String(ctx.params.workerUrl),
				);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}
		if (ctx.params.mode === 'persistence-cost') {
			try {
				results.persistenceCost = await runPersistenceCost({
					db: 'persistence-cost-default',
					blocks: Number(ctx.params.blocks ?? 400),
				});
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// persist-reload: prove IndexedDB persistence + eth_getLogs survive a REAL
		// page reload. phase 'write' builds + persists; the test reloads the page
		// (wiping JS state); phase 'read' creates a fresh node that auto-loads from
		// IndexedDB and re-queries everything (incl. eth_getLogs).
		if (ctx.params.mode === 'persist-reload') {
			try {
				if (ctx.phase === 'write') {
					results.write = await persistWrite();
				} else {
					results.read = await persistRead(
						String(ctx.params.address),
						{},
						{
							pinned: Number(ctx.params.pinned),
							beforeTransfer: Number(ctx.params.beforeTransfer),
						},
					);
				}
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// state-roundtrip: the state-owning features ACROSS a transaction boundary —
		// the four evm_set* cheats applied BETWEEN two transactions and observed by the
		// execution of the next one, and a dumpState taken AFTER a transaction reloaded
		// into a fresh node that then keeps behaving identically.
		if (ctx.params.mode === 'state-roundtrip') {
			try {
				results.stateRoundTrip = await runStateRoundTrip();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// genesis/cheats/perf: custom genesis (initialState), runtime evm_set*
		// cheats, and a trie-vs-none perf comparison.
		if (ctx.params.mode === 'genesis-cheats-perf') {
			try {
				results.genesisCheatsPerf = await runGenesisCheatsPerf();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// statetest (track B): real ethereum/tests GeneralStateTests against
		// computeStateRoot: true: assert the post-state root + logs hash match.
		if (ctx.params.mode === 'statetest') {
			try {
				const fixtures = ctx.params.fixtures as {name: string; json: any}[];
				results.stateTests = await runStateTests(fixtures);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// trie-derived: the trie is DERIVED from the flat state (dump and reload,
		// no trie in 'none' mode, history in trie mode).
		if (ctx.params.mode === 'trie-derived') {
			try {
				results.trieDerived = await runTrieDerivedChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// storage-collision: creations at occupied addresses, in both state modes.
		if (ctx.params.mode === 'storage-collision') {
			try {
				results.storageCollision = await runStorageCollisionChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// viem-surface: drive the node through a typical viem/wagmi lifecycle and
		// report which EIP-1193 methods were exercised + which are unsupported.
		if (ctx.params.mode === 'viem-surface') {
			try {
				results.viemSurface = await viemSurfaceProbe();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// conformance: differential test the node's receipt/RPC layer against a
		// trie-backed @ethereumjs/vm runTx reference over a battery of signed txs,
		// for BOTH state modes. Returns per-step mismatch reports.
		if (ctx.params.mode === 'conformance') {
			try {
				const out = await runConformance();
				results.conformance = out;
				results.conformanceTotalMismatches =
					out.none.totalMismatches + out.trie.totalMismatches;
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// worker: prove the comlink Worker wrapper works (same API) and that the
		// main thread stays non-blocking while the Worker computes.
		if (ctx.params.mode === 'worker') {
			try {
				const out = await workerRoundtrip(
					String(ctx.params.workerUrl),
					Number(ctx.params.sumTo ?? 200000),
				);
				results.number = out.number;
				results.engineId = out.engineId;
				// Every plain field the worker-host proxy must forward, read back
				// through comlink so an omission fails here instead of silently
				// reading `undefined` in a consumer.
				results.senderMode = out.senderMode;
				results.computeStateRoot = out.computeStateRoot;
				// ...and the same question with NO field named: every key a main-thread
				// node has, compared across the boundary, so a field added to `SlimNode`
				// later is covered without anybody remembering to add it here.
				results.shapeGaps = out.shapeGaps;
				results.mainThreadSampleCount = out.mainThreadSampleCount;
				timings.push({label: 'workerRoundtripAvg', ms: out.roundtripAvgMs});
				timings.push({label: 'mainThreadMaxGap', ms: out.mainThreadMaxGapMs});
				timings.push({label: 'workerCompute', ms: out.workerComputeMs});
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// engine-misuse: the same Worker path, driven by a worker module that misuses
		// `createEngine`. What is under test is what the MAIN THREAD gets: the refusal
		// used to throw during the worker module's evaluation, so `expose()` never ran
		// and `createWorkerNode()` never settled at all.
		if (ctx.params.mode === 'engine-misuse') {
			try {
				results.mainThread = await driveMisusedEngineWorker(
					String(ctx.params.workerUrl),
				);
				// ...and the worker's own half, on the value THIS bundle's worker module
				// passes: an engine-shaped object, i.e. the non-promise branch of the
				// message.
				results.early = reportEarlySignal({id: 'pretend-engine'});
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// node-factory: a worker module that creates its own node through
		// `exposeNode({createNode})`, driven by the ordinary client.
		if (ctx.params.mode === 'node-factory') {
			try {
				Object.assign(
					results,
					await runNodeFactoryChecks(String(ctx.params.workerUrl)),
				);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// worker-console-log: console logging enabled in the worker module through
		// `exposeNode({createConsoleLog})`, observed from this thread (ADR 0018).
		if (ctx.params.mode === 'worker-console-log') {
			try {
				results.workerConsoleLog = await runWorkerConsoleLogChecks(
					String(ctx.params.workerUrl),
				);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// serve-on-port: the node serves `request` on a port it is handed, for a
		// consumer in another worker; the same battery on both kinds of node.
		if (ctx.params.mode === 'serve-on-port') {
			try {
				const workerUrl = String(ctx.params.workerUrl);
				results.worker = await serveOnPortFromWorker(workerUrl);
				results.mainThread = await serveOnPortFromMainThread(workerUrl);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// state-history-transports: historical reads through a worker-hosted node
		// and over served ports answer exactly as `node.request` does.
		if (ctx.params.mode === 'state-history-transports') {
			try {
				results.transports = await runStateHistoryTransportChecks(
					String(ctx.params.workerUrl),
				);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// worker-rpc-errors: every refusal a worker-hosted node raises reaches the
		// main thread as the RpcError a main-thread node raises.
		if (ctx.params.mode === 'worker-rpc-errors') {
			try {
				results.errors = await runWorkerRpcErrorChecks(
					String(ctx.params.workerUrl),
				);
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// hardforks: what `createNode({hardfork})` offers, and what each fork
		// changes (helpers/hardforks.ts), plus the option's own refusals.
		if (ctx.params.mode === 'hardforks') {
			try {
				results.hardforks = {
					battery: await runHardforkChecks(),
					construction: await runHardforkConstructionChecks(),
				};
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// genesis-timestamp: block 0's timestamp, pinned by `genesisTimestamp`.
		if (ctx.params.mode === 'genesis-timestamp') {
			try {
				results.genesisTimestamp = {
					battery: await runGenesisTimestampChecks(),
					construction: await runGenesisTimestampConstructionChecks(),
					worker: await runGenesisTimestampWorkerChecks(
						String(ctx.params.workerUrl),
					),
				};
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// block-clock: the node's clock and the time cheats that move it.
		if (ctx.params.mode === 'block-clock') {
			try {
				results.blockClock = await runBlockClockChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// queued-transactions: what waits for the next block.
		if (ctx.params.mode === 'queued-transactions') {
			try {
				results.queuedTransactions = await runQueuedTransactionChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// transaction-fields: what the node says of a transaction.
		if (ctx.params.mode === 'transaction-fields') {
			try {
				results.transactionFields = await runTransactionFieldChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// state-cheat-aliases: the state cheats under Hardhat's and anvil's names.
		if (ctx.params.mode === 'state-cheat-aliases') {
			try {
				results.stateCheatAliases = await runStateCheatAliasChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// snapshots: evm_snapshot / evm_revert and anvil's names for them.
		if (ctx.params.mode === 'snapshots') {
			try {
				results.snapshots = await runSnapshotChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		// snapshot-cost: the time a snapshot and a revert take, by state size.
		if (ctx.params.mode === 'snapshot-cost') {
			try {
				results.snapshotCost = await runSnapshotCost();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		if (ctx.params.mode === 'log-block-timestamp') {
			try {
				results.logBlockTimestamp = await runLogBlockTimestampChecks();
			} catch (e) {
				errors.push(String((e as Error)?.stack ?? (e as Error)?.message ?? e));
			}
			return {results, timings, errors, env: captureEnv()};
		}

		return {
			results: {},
			timings: [],
			errors: [`unknown mode: ${String(ctx.params.mode)}`],
			env: captureEnv(),
		};
	},
};

export default cut;
