/**
 * engine.ts — the node-side half of the engine seam: the DEFAULT engine
 * (`@ethereumjs/evm` via `runCall` for reads, `@ethereumjs/vm`'s `runTx` for
 * transactions), plus {@link connectEngine}, the one place an engine is brought
 * up.
 *
 * This is the engine the node uses when the consumer supplies none, and it is
 * exactly what the node's pure-read helper and its mining loop used to do inline.
 * Everything `@ethereumjs/vm` needs in order to make a call READ-ONLY lives HERE
 * rather than in the node above the seam — the checkpoint/revert and the EIP-2929
 * warm/access reset are both requirements of this EVM, not of "a read". An engine
 * that is structurally incapable of committing (revm's `call`) needs neither, and
 * the checkpoint is not free: it copies the account and code maps (when it also
 * cloned every account, 0.384 ms per call at 2002 accounts, larger than the whole
 * revm read it would be wrapping). See
 * `docs/adr/0005-revm-reads-the-nodes-state-through-simplestatemanagers-stacks.md`.
 *
 * The same rule decides where the TRANSACTION half's ethereumjs-specific settings
 * live: inside this module, at `transact` below. For the one of them that turned
 * out to buy a BEHAVIOUR the other engine could not reproduce
 * (`skipBlockGasLimitValidation`), the same rule decided that the behaviour had to
 * go rather than the seam bend around it.
 */
import {runTx, type VM} from '@ethereumjs/vm';
import type {StateManagerInterface} from '@ethereumjs/common';
import {
	equalsBytes,
	EthereumJSError,
	KECCAK256_NULL,
	type Address,
} from '@ethereumjs/util';
import type {Message} from '@ethereumjs/evm';
import type {TypedTransaction} from '@ethereumjs/tx';
import {EngineFailure} from './engine-failure.js';
import type {OverlayStorageStateManager} from './state-manager.js';
import type {
	Engine,
	EngineContext,
	ReadCallRequest,
	ReadCallResult,
	TransactionRequest,
	TransactionResult,
} from './types.js';

/** The default engine's stable identifier, as reported by `node.engine.id`. */
export const ETHEREUMJS_ENGINE_ID = '@ethereumjs/evm';

/**
 * Wrap the node's own `@ethereumjs/vm` as an engine, covering BOTH operations.
 * Built by the node (it needs the VM and the node's state manager), so it never
 * needs `connect`.
 */
export function createEthereumjsEngine(deps: {
	vm: VM;
	stateManager: OverlayStorageStateManager;
}): Engine {
	const {vm, stateManager} = deps;
	const evm = vm.evm;
	/** What an execution leaves in the EVM, and one that threw had no time to clean. */
	const cleanUp = () => {
		evm.journal?.cleanJournal?.();
		stateManager.originalStorageCache?.clear?.();
		(
			evm as {transientStorage?: {clear?: () => void}}
		).transientStorage?.clear?.();
	};
	return {
		id: ETHEREUMJS_ENGINE_ID,
		// This engine records calls through the EVM's own `beforeMessage` event;
		// see {@link recordCallsDuring}.
		recordsCalls: true,
		async call(request: ReadCallRequest): Promise<ReadCallResult> {
			// eth_call / eth_estimateGas must NEVER mutate state. runCall on a CREATE
			// bumps the caller nonce (for address derivation) and writes storage, so we
			// checkpoint the state manager and revert after — reads stay pure.
			//
			// CRITICAL: runCall (unlike runTx) does NOT reset the EVM journal's
			// warm/access (EIP-2929) tracking or the EIP-2200 original-storage cache
			// between calls — only runTx calls journal.cleanup(). Without resetting them
			// here, slot warmth + "original value" leak from one pure call into the next,
			// so the SECOND+ eth_estimateGas for a warm SSTORE comes back ~2000 gas too
			// low (warm/dirty pricing instead of SSTORE_RESET). viem then uses that
			// under-estimate as the tx gas LIMIT and the real tx runs OUT OF GAS. Reset
			// the per-tx EVM state before each call so every estimate is computed from a
			// clean baseline, exactly as a fresh transaction would see it. (cleanJournal
			// + originalStorageCache.clear() reset only the warm/access bookkeeping; they
			// do NOT mutate account state.)
			evm.journal?.cleanJournal?.();
			stateManager.originalStorageCache?.clear?.();
			const depth = stateManager.depth;
			await stateManager.checkpoint();
			try {
				const {result: res, recordedCalls} = await recordCallsDuring(
					evm,
					request.recordCallsTo,
					() =>
						evm.runCall({
							caller: request.from,
							to: request.to,
							data: request.data,
							value: request.value,
							gasLimit: request.gasLimit,
							block: request.block as any,
						}),
				);
				const error = res.execResult.exceptionError?.error;
				return {
					returnValue: res.execResult.returnValue,
					executionGasUsed: res.execResult.executionGasUsed,
					error,
					...(recordedCalls === undefined
						? {}
						: {
								// A TOP-LEVEL READ REFUSED BEFORE IT EXECUTED records nothing.
								// `beforeMessage` fires BEFORE `_executeCall` moves the value
								// (`@ethereumjs/evm` 10.2.0 `evm.js`), so for a value the sender
								// cannot afford the listener has already seen the top-level frame,
								// which then exits without running a single opcode. revm-wasm
								// reports that case as a validation error with an empty list, and
								// the seam's rule is that a frame refused before it runs is not
								// recorded, so drop it. Matched on this EVM's own words for the
								// two value-transfer refusals: they are only ever the TOP-LEVEL
								// frame's error here, because a nested frame's unaffordable value is
								// refused in `_baseCall` before it is a message at all.
								recordedCalls: REFUSED_BEFORE_EXECUTION.has(error ?? '')
									? []
									: recordedCalls,
							}),
				};
			} finally {
				// Not one level: an EVM that threw left those of its frames open.
				stateManager.revertTo(depth);
				// ...AND AFTER IT, for the transaction that follows. Two leftovers, both
				// measured by `test/helpers/read-purity.ts`:
				//  - the journal. `runTx` STARTS with `journal.cleanup()` (`@ethereumjs/vm`
				//    10.2.0, `runTx/inner.js`), which is EIP-161's end-of-transaction cleanup: it
				//    DELETES every touched account that is empty. So the touched set a read
				//    left behind made the next transaction delete an empty account (a
				//    genesis or cheat-made one, or a precompile) the read had merely called,
				//    which a node that never served the read keeps.
				//  - the original-storage cache, which SSTORE prices against (EIP-2200 /
				//    EIP-3529) and `runTx` clears only when it ENDS. A read caches the
				//    value it saw first, so a historical read, a read with a state override,
				//    or a read followed by `evm_setStorageAt` or `evm_revert` made the next
				//    transaction's SSTORE pay (and refund) against a value that was never
				//    the block's: different gas, different receipts.
				// Either way a read changed what a later block does, and a chain replayed
				// without its reads (ADR 0019) came out different. Cleaning here is the
				// same reset as above, and touches no account.
				cleanUp();
			}
		},

		async transact(request: TransactionRequest): Promise<TransactionResult> {
			// ONE SKIP FLAG LIVES HERE, and nowhere else. It is `@ethereumjs/vm`'s OWN
			// vocabulary, which is why it lives inside this engine rather than on the
			// neutral request:
			//
			//   skipHardForkValidation  skips re-checking the transaction's own
			//                           hardfork-activation rules; the node builds every
			//                           block on the ONE `Common` it created, so there is
			//                           no second fork for a transaction to be valid
			//                           under. An engine with no equivalent simply does
			//                           not have the check to skip.
			//
			// `skipBlockGasLimitValidation` USED TO LIVE HERE TOO, and it is GONE. It let
			// a transaction whose gas limit exceeded the block's be mined against a
			// limit the block did not have, and ONLY on this engine: `revm-wasm` expresses
			// the same relaxation as a simulation switch (`disableBlockGasLimit`) and
			// REFUSES to combine any simulation switch with committing, so the same
			// transaction came back rejected there (`CallerGasLimitMoreThanBlock`). Same
			// node, same transaction, two answers by engine, which is precisely the
			// failure the seam exists to remove, and it is also why this was never made a
			// neutral request field: a field one engine could only throw on is not a
			// neutral request field, it is a promise the next engine cannot keep.
			//
			// SO THE RELAXATION IS BOUGHT BY CONFIGURATION INSTEAD. Both engines now
			// enforce the block's gas limit, and a consumer who wants enormous gas limits
			// raises `blockGasLimit` (`NodeOptions`, default 30,000,000), which both
			// engines honour by construction because they are handed the same block. The
			// node refuses an over-limit transaction ITSELF, at submit, so the refusal can
			// name the numbers and the knob (see `refuseIfOverBlockGasLimit` in ./node.ts).
			// `runTx`'s own "tx has a higher gas limit than the block" is the backstop
			// under it, enforcing the same rule in this EVM's own words.
			//
			// NOTE that the conformance battery's reference `runTx` passes BOTH flags
			// still, so neither dropping one here nor restoring it would show up as a
			// receipt diff. The battery asserts the NODE's answer per engine instead
			// (`block gas limit refuses an over-limit tx; blockGasLimit lifts it`).
			//
			// A transaction refused before execution (an unaffordable fee or value, a bad
			// nonce) THROWS out of `runTx` before `runCall`, so it reaches no listener and
			// needs none of the read path's top-level filtering below.
			const run = () =>
				runTx(vm, {
					// THE SEAM'S SENDER, PINNED FOR `runTx`. See {@link asSender}: this
					// engine executes on behalf of `request.sender` and derives nothing.
					tx: asSender(request.tx, request.sender),
					block: request.block,
					skipHardForkValidation: true,
				});
			const depth = stateManager.depth;
			const {result: res, recordedCalls} = await recordCallsDuring(
				evm,
				request.recordCallsTo,
				request.allowContractSender
					? () => sentByContract(stateManager, request.sender, run)
					: run,
			).catch((e: unknown) => {
				cleanUp();
				// `runTx` REFUSES a transaction before it runs any of it, with an error of its
				// own kind and every level closed. Anything else is a failure.
				const refused = e instanceof EthereumJSError;
				if (refused && stateManager.depth === depth) throw e;
				throw new EngineFailure(e);
			});
			return {
				...(recordedCalls === undefined ? {} : {recordedCalls}),
				status: (res.receipt as any).status === 0 ? 0 : 1,
				// `totalGasSpent` is NET of refunds (`gasRefund` is already subtracted),
				// which is what a receipt reports and what the sender paid for.
				gasUsed: res.totalGasSpent,
				// The base fee of the block this transaction is IN, which is the node's
				// own (it builds every block with one). `?? 0n` covers a pre-London header,
				// where there is no base fee to add and a legacy transaction's price is its
				// `gasPrice` regardless.
				effectiveGasPrice: effectiveGasPrice(
					request.tx,
					request.block.header.baseFeePerGas ?? 0n,
				),
				logs: (res.execResult.logs ?? []).map(([address, topics, data]) => ({
					address,
					topics,
					data,
				})),
				logsBloom: res.bloom.bitvector,
				createdAddress: res.createdAddress?.bytes,
			};
		},
	};
}

/**
 * `@ethereumjs/evm`'s words for a top-level value transfer it refused before the
 * frame ran (`EVMError.errorMessages.INSUFFICIENT_BALANCE` / `VALUE_OVERFLOW`).
 */
const REFUSED_BEFORE_EXECUTION: ReadonlySet<string> = new Set([
	'insufficient balance',
	'value overflow',
]);

/**
 * Run `execute` and, when `recordCallsTo` is set, record the input of every
 * call frame whose CODE ADDRESS is that address, in execution order: the default
 * engine's half of `recordCallsTo` / `recordedCalls`
 * (`docs/adr/0018-console-log-is-observed-never-answered.md`).
 *
 * THROUGH `beforeMessage`, which `@ethereumjs/evm` 10.2.0 emits from `runCall`
 * for EVERY frame, top-level and nested, BEFORE the frame's checkpoint, so a
 * frame that later reverts (or sits inside one that does) is seen. The nested
 * refusals (depth over 1024, a value the caller cannot afford) happen in the
 * interpreter's `_baseCall` before it calls `runCall`, so a refused frame never
 * reaches the listener, which is exactly the seam's rule. A CREATE frame has no
 * `to` at that point (its address is derived later, in `_executeCreate`), so it
 * has no code address to match and is never recorded. DELEGATECALL and CALLCODE
 * carry the callee as `codeAddress` with `to` the caller, which is why the match
 * is on `codeAddress`.
 *
 * OBSERVATION ONLY: the listener is synchronous (one argument, so `_emit` does
 * not await it) and touches nothing the EVM reads, so gas and state are
 * byte-identical with and without it. It is attached ONLY for the duration of a
 * request that asked and removed in a `finally`, so a request without
 * `recordCallsTo` pays nothing. The node runs one piece of work at a time
 * (ADR 0012), so no other request's frames can reach a listener attached here.
 *
 * The bytes are COPIED: a nested frame's `data` is read out of the caller's
 * memory, and a recording must not change if that memory is reused.
 */
async function recordCallsDuring<T>(
	evm: VM['evm'],
	recordCallsTo: Address | undefined,
	execute: () => Promise<T>,
): Promise<{result: T; recordedCalls?: Uint8Array[]}> {
	if (recordCallsTo === undefined) return {result: await execute()};
	const events = evm.events;
	if (events === undefined) {
		// Unreachable with `@ethereumjs/vm`'s own EVM, which always has an emitter;
		// stated rather than assumed, because recording nothing here would be the
		// silent mute the declared capability exists to prevent.
		throw new Error(
			`webevm: the ${ETHEREUMJS_ENGINE_ID} engine was asked to record calls, but its EVM has no event emitter to observe frames with.`,
		);
	}
	const target = recordCallsTo.bytes;
	const recordedCalls: Uint8Array[] = [];
	const listener = (message: Message) => {
		if (message.to === undefined) return; // a CREATE: never recorded
		if (equalsBytes(message.codeAddress.bytes, target)) {
			recordedCalls.push(message.data.slice());
		}
	};
	events.on('beforeMessage', listener);
	try {
		return {result: await execute(), recordedCalls};
	} finally {
		events.off('beforeMessage', listener);
	}
}

/**
 * Run a transaction whose sender holds code. `runTx` has no switch for EIP-3607: it
 * reads the sender's account once, and refuses it when its code hash is not the empty
 * one. So the account it is handed says "no code" the first time it is asked, and the
 * truth from then on, since `runTx` writes that same object back with the new balance
 * and nonce. The state is never touched, so the sender's code runs when it is called.
 *
 * If a later `runTx` reads it in another order, the transaction is refused and nothing
 * runs (`contractChecks` in `test/helpers/queued-transactions.ts` would say so).
 */
async function sentByContract<T>(
	stateManager: StateManagerInterface,
	sender: Address,
	run: () => Promise<T>,
): Promise<T> {
	const {getAccount} = stateManager;
	const restore = () => {
		stateManager.getAccount = getAccount;
	};
	stateManager.getAccount = async (address) => {
		const account = await getAccount.call(stateManager, address);
		if (account === undefined || !address.equals(sender)) return account;
		restore();
		const {codeHash} = account;
		return Object.defineProperty(account, 'codeHash', {
			configurable: true,
			get() {
				Object.defineProperty(account, 'codeHash', {value: codeHash});
				return KECCAK256_NULL;
			},
		});
	};
	try {
		return await run();
	} finally {
		restore();
	}
}

/**
 * `tx` AS SEEN BY `runTx` WHEN IT ASKS WHO SENT IT: the seam's sender, and nothing
 * else changed.
 *
 * WHY THIS EXISTS. The sender crosses the seam as a VALUE
 * (`TransactionRequest.sender`) because it is only sometimes recoverable from the
 * transaction: `senderMode:'trusted'` states it instead, and it may then differ
 * from what the signature recovers to (ADR 0002). But `runTx` has no `sender`
 * option — it reads the sender through exactly one call, `tx.getSenderAddress()`,
 * and uses the result as `caller` for the whole transaction. So SOMETHING has to
 * bridge the value onto that one call, and the right place is here: this is
 * `@ethereumjs/vm`'s own vocabulary, exactly like the two `skip*Validation` flags
 * above, and an engine with a real sender parameter (revm) needs none of it.
 *
 * WHY A VIEW RATHER THAN A PINNED INSTANCE. The node used to shadow
 * `getSenderAddress()` on the transaction it parsed, which made the pin visible to
 * everything downstream and made the guarantee a convention every engine had to
 * know about. `Object.create` leaves the node's transaction untouched and frozen:
 * the pin lives for exactly one `runTx` call, and nothing outside this function can
 * read a fabricated sender back off the transaction. The prototype carries every
 * field and method `runTx` reads (`type`, `nonce`, `to`, `value`, `data`,
 * `gasLimit`, the fee fields, `supports`, `getIntrinsicGas`, `getUpfrontCost`,
 * `hash`), so the only thing this changes is the answer to the sender question.
 *
 * It is applied UNCONDITIONALLY — never "only when it differs" — because comparing
 * would mean calling `tx.getSenderAddress()`, i.e. paying the ~1.6 ms ecrecover
 * that `senderMode:'trusted'` exists to skip.
 */
function asSender(tx: TypedTransaction, sender: Address): TypedTransaction {
	return Object.create(tx, {
		getSenderAddress: {value: () => sender},
	}) as TypedTransaction;
}

/**
 * Legacy-safe effective gas price: what THIS engine charged the sender per gas.
 *
 * It lives behind the seam because the engine that executed the transaction is the
 * engine that charged it, so the fee arithmetic has one implementation per engine
 * and none in the node — an engine reporting a price it did not charge is a bug in
 * that engine, not a disagreement between the node and itself.
 *
 * Type-0 (legacy) txs have no `maxFeePerGas`, so reading it unconditionally throws
 * ("Cannot mix BigInt and other types"). Branch on the field so legacy receipts
 * compute their `effectiveGasPrice` correctly.
 */
function effectiveGasPrice(tx: TypedTransaction, blockBaseFee: bigint): bigint {
	const anyTx = tx as any;
	if (anyTx.maxFeePerGas !== undefined && anyTx.maxFeePerGas !== null) {
		const maxFee: bigint = anyTx.maxFeePerGas;
		const maxPrio: bigint = anyTx.maxPriorityFeePerGas ?? 0n;
		const tip =
			maxFee - blockBaseFee < maxPrio ? maxFee - blockBaseFee : maxPrio;
		return tip + blockBaseFee;
	}
	return anyTx.gasPrice as bigint;
}

/**
 * Bring an engine up for this node, or FAIL THE WHOLE CONSTRUCTION.
 *
 * THE POINT OF THIS FUNCTION IS THE ABSENCE OF A FALLBACK. Every other outcome
 * here is a silent lie: a consumer who passed a revm engine and was quietly
 * given `@ethereumjs/evm` instead would get a node that comes up, answers every
 * call correctly, and runs an order of magnitude slower than they believe. They
 * would measure it, be confused, and have no signal to follow. So there is no
 * `catch` that continues, no default substituted on failure, and no partially
 * connected engine: if the engine cannot serve this node, `createNode()` throws
 * (honest edge — see `docs/adr/0004-no-account-or-signing-methods.md` for the
 * same convention on the RPC surface).
 *
 * Three ways an injected engine fails, all landing here at construction rather
 * than at the first opcode:
 *  1. it is not an `Engine` at all (a stray object, a module namespace, a
 *     forgotten `await` on `createRevmEngine()`) — otherwise the node comes up
 *     and dies at the first `eth_call` with a `not a function` TypeError that
 *     reads like a node bug;
 *  2. it implements only HALF the seam: no usable `transact`. There is no second
 *     engine to mine on, so this is a missing capability the node cannot supply;
 *  3. the node REQUIRES CALL RECORDING (`requirements.recordCalls`, set by a
 *     console-logging node) and the engine does not DECLARE it
 *     ({@link Engine.recordsCalls}). Refused here, before `connect`, because an
 *     engine that never heard of `recordCallsTo` would ignore it and the node
 *     would log nothing, silently (ADR 0018). When the engine says WHY it cannot
 *     (`{unavailable: reason}`), the reason is quoted verbatim, as a `connect()`
 *     error is. Without the requirement nothing about it is checked;
 *  4. its `connect(context)` throws, either because it cannot initialise (no
 *     wasm, no memory) or because it refuses this node's configuration (the
 *     revm engine refuses a hardfork it cannot cost, ADR 0008).
 *
 * The engine's own message is preserved verbatim inside the thrown error's
 * message (not only as `cause`), because the engine is the only party that
 * knows WHY, and browser consoles routinely show a message without its cause.
 */
export async function connectEngine(
	engine: Engine,
	context: EngineContext,
	requirements: EngineRequirements = {},
): Promise<void> {
	if (typeof engine?.call !== 'function' || typeof engine?.id !== 'string') {
		throw new Error(
			`webevm: the value passed as \`engine\` is not an Engine — it must have a string \`id\` and a \`call(request)\` method (got ${describe(engine)}). ` +
				`The node does NOT fall back to the default @ethereumjs/evm engine, because a node running an engine you did not ask for is indistinguishable from one that works. ` +
				`If you built it with an async factory (e.g. \`createRevmEngine()\`), await it first.`,
		);
	}
	// `transact` IS REQUIRED, and this is the guard that says so at construction.
	// It was briefly optional — for exactly as long as the shipped revm engine had
	// no write half — and an engine that omitted it had its transactions mined on
	// the node's own `@ethereumjs/vm`. That fallback is GONE: a node must run ONE
	// EVM, so `node.engine` names the engine that answered its reads AND executed
	// its transactions, and a receipt can be attributed to it.
	//
	// MISSING and BROKEN are refused together, in the same words, because they are
	// the same mistake from the node's point of view (a half-built engine) and
	// neither can be served: there is no second engine to fall back to, and one
	// substituted silently is the lie `connectEngine` exists to refuse.
	if (typeof (engine as Engine).transact !== 'function') {
		throw new Error(
			`webevm: the engine '${engine.id}' has no usable \`transact\` method (got ${typeof engine.transact}). ` +
				`An Engine implements BOTH operations — \`call\` for reads and \`transact\` to execute and commit a signed transaction — because the node executes its transactions on the engine you passed. ` +
				`It is deliberately NOT filled in with the default @ethereumjs/evm engine: a node running one EVM for reads and another for transactions has two chances to disagree with itself, and a receipt from it cannot be attributed to the engine ${'`node.engine`'} names.`,
		);
	}
	// CALL RECORDING, checked only when the node requires it, and BEFORE `connect`
	// so a refused engine is never bound to this node (the revm engine binds to the
	// first node it is given and refuses a second).
	if (requirements.recordCalls === true && engine.recordsCalls !== true) {
		const declared = engine.recordsCalls;
		const reason =
			typeof declared === 'object' &&
			declared !== null &&
			typeof declared.unavailable === 'string'
				? ` The engine says: "${declared.unavailable}".`
				: ` It does not declare \`recordsCalls: true\` (got ${declared === undefined ? 'nothing' : describeDeclaration(declared)}), so it would ignore \`recordCallsTo\` and the node would log nothing, silently.`;
		throw new Error(
			`webevm: the engine '${engine.id}' does not record calls (the \`recordsCalls\` capability), which console logging needs, so the node was NOT created.` +
				reason +
				` The node does NOT fall back to the default @ethereumjs/evm engine for it: a node running an engine you did not ask for is indistinguishable from one that works. ` +
				`Pass an engine that records calls, or create the node without console logging.`,
		);
	}
	try {
		await engine.connect?.(context);
	} catch (err) {
		throw new Error(
			`webevm: the engine '${engine.id}' could not be connected, so the node was NOT created. ` +
				`It is deliberately NOT replaced by the default @ethereumjs/evm engine: that node would work, return correct results, and run at a completely different speed from the one you asked for, silently. ` +
				`Fix the engine's configuration or pass a different engine. Cause: ${message(err)}`,
			{cause: err},
		);
	}
}

/**
 * What the node REQUIRES of an engine beyond the seam's two operations, checked
 * by {@link connectEngine} at construction. Each entry is a capability an engine
 * DECLARES; absent or `false`, nothing about it is checked.
 */
export interface EngineRequirements {
	/**
	 * The node will set `recordCallsTo` (console logging, ADR 0018), so the engine
	 * must declare {@link Engine.recordsCalls} as `true`.
	 */
	readonly recordCalls?: boolean;
}

/** A short rendering of a malformed `recordsCalls` declaration. */
function describeDeclaration(value: unknown): string {
	try {
		return JSON.stringify(value) ?? typeof value;
	} catch {
		return typeof value;
	}
}

/** A short, safe rendering of whatever was passed as an engine. */
function describe(value: unknown): string {
	if (value === null) return 'null';
	if (typeof value !== 'object') return typeof value;
	if (typeof (value as Engine).id === 'string') {
		return `an object with id '${(value as Engine).id}' and no call()`;
	}
	return `an object with keys [${Object.keys(value as object).join(', ')}]`;
}

function message(err: unknown): string {
	return String((err as Error)?.message ?? err);
}
