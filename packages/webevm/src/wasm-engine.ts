/**
 * wasm-engine.ts: the node's EVM over a wasm artifact, shared by `webevm/revm`
 * (./revm.ts) and `webevm/evm2` (./evm2.ts).
 *
 * The two artifacts speak one ABI through one loader (`evm-wasm-loader`), and
 * evm2's rejections are worded as revm's, so everything below is the same code
 * for both. The comments say "revm" because revm is what they were measured on.
 * The evm2 half of every claim is the same `test/revm-*.spec.ts` suite, run with
 * `WASM_ENGINE=evm2` (ADR 0020).
 *
 * Internal: consumers import one of the two entry points.
 *
 * BOTH HALVES OF THE SEAM. `call` serves `eth_call`, `eth_estimateGas` and
 * `eth_fillTransaction`'s estimation; `transact` executes a signed transaction
 * AND COMMITS it, which is the node's mining path. They are asymmetric in ONE
 * respect and it is a transaction's VALIDITY: `call` relaxes base fee, block gas
 * limit and EIP-3607 because a simulation is not a transaction, and `transact`
 * relaxes NOTHING: `revm-wasm` refuses to combine any of those switches with
 * committing, so the asymmetry is enforced by the binding rather than merely
 * intended. The one exception is an impersonated sender that holds code, whose
 * transaction runs without committing and is then applied (see `transact`). `Revm#call` is additionally incapable of committing whatever its
 * options say, so a read needs neither the checkpoint/revert nor the EIP-2929
 * reset the default `@ethereumjs/evm` engine pays for.
 *
 * WHAT IT COSTS. State is read AND WRITTEN through `SimpleStateManager`'s public
 * checkpoint stacks plus the node's own storage overlays (see
 * ./revm-state-store.ts, ADR 0005 for the reach-through and ADR 0010 for the
 * ownership decision), which is the only synchronous view of the node's state
 * that exists. EVERY node runs on that state, `computeStateRoot: true` included:
 * the trie there is DERIVED from the flat state between blocks and no engine
 * ever reads it (ADR 0014, which lifted this engine's former refusal of trie
 * mode, as a root-computing node was then called).
 * THE NODE KEEPS OWNING STATE: nothing is copied into wasm, and a transaction
 * writes back only the accounts it touched and the slots that changed.
 *
 * AND WHICH FORKS. It serves the hardforks whose transaction costing the node's
 * own arithmetic reproduces AND the PROTOCOL agrees with
 * (`WASM_SPEC_BY_HARDFORK`: Berlin through Osaka today), and refuses the rest
 * BY NAME at construction (`WASM_REFUSED_HARDFORKS`): Amsterdam, whose gas model
 * `./intrinsic-gas.ts` does not implement. Prague and Osaka were refused until
 * the node applied their gas rules above the seam (ADR 0008's fourth amendment,
 * ADR 0015).
 */
import {EngineFailure} from './engine-failure.js';
import type {Common} from '@ethereumjs/common';
import type {Block} from '@ethereumjs/block';
import type {TypedTransaction} from '@ethereumjs/tx';
import {
	bigIntToBytes,
	bytesToBigInt,
	equalsBytes,
	generateAddress,
	setLengthLeft,
} from '@ethereumjs/util';
import type {OverlayStorageStateManager} from './state-manager.js';
import type {
	Authorization,
	BlockEnv,
	Evm,
	ExecuteOptions,
	Outcome,
	SpecName,
} from 'evm-wasm-loader';
import {intrinsicGas} from './intrinsic-gas.js';
import type {
	SimpleStateManagerStore,
	WasmEngineEntry,
} from './revm-state-store.js';
import type {
	Engine,
	EngineContext,
	FrameRecording,
	ReadCallRequest,
	ReadCallResult,
	TransactionRequest,
	TransactionResult,
} from './types.js';

/** What tells one wasm engine from another in what a consumer reads. */
export interface WasmEngineIdentity {
	/** `node.engine.id`, which is also the npm package the artifact comes from. */
	readonly id: string;
	/** The entry point that built the engine, which every error starts with. */
	readonly entry: WasmEngineEntry;
	/** The EVM's own name, in sentences. */
	readonly name: string;
	/** The first release of the `id` package whose artifact records calls. */
	readonly recordsCallsSince: string;
	/** The same for frames. Absent when no release does. */
	readonly recordsFramesSince?: string;
}

/**
 * ethereumjs hardfork name -> revm spec: the hardforks this engine ADMITS.
 *
 * The node runs Cancun, Prague or Osaka (`NodeOptions.hardfork`), so this table
 * is reached by every node, and it is still a GUARD as much as a feature: an
 * engine that silently ran one fork's rules on a node configured for another
 * would charge different gas from the default engine and nothing would say so.
 *
 * WHAT MAKES A FORK ADMISSIBLE is not that revm has a spec for it, and it is not
 * that the node and revm AGREE about it either. Agreement is necessary and not
 * sufficient: everything the node computes ABOUT a transaction — today the
 * shared intrinsic-gas arithmetic in ./intrinsic-gas.ts, and the read budget
 * assembled in `call` below — must (a) still agree with what revm ENFORCES under
 * that spec, and (b) be what the PROTOCOL charges at that fork, judged by
 * something that is neither of the two. Clause (b) is not decoration: the engine
 * SUBTRACTS `intrinsicGas()` from what revm spent and the node adds the same
 * number back, so the two sides agree about intrinsic gas by construction and a
 * term that is wrong at a fork is wrong on both sides at once.
 *
 * Prague and Osaka once failed (a): the node's estimate ignored EIP-7623's
 * calldata floor and its read budget exceeded EIP-7825's cap, both of which revm
 * enforces. The node now applies both above the seam, so every read it hands
 * this engine is one revm accepts (ADR 0015), and both are admitted. Berlin,
 * London and Paris once failed (b): both
 * this node and `revm-wasm@0.3.0` charged EIP-3860's initcode word cost there,
 * and EIP-3860 arrived in Shanghai. `revm-wasm@0.3.1` fixed its half, and
 * ./intrinsic-gas.ts now gates the term on the node's `Common`, so all three are
 * back.
 *
 * ADDING A FORK BELOW BERLIN COSTS MORE THAN A LINE HERE. ./intrinsic-gas.ts is
 * protocol-correct over Istanbul..Osaka only: it hardcodes EIP-2028's 16 gas per
 * non-zero calldata byte, which was 68 before Istanbul, so a pre-Istanbul entry in
 * this table would make `eth_estimateGas` UNDER-estimate by 52 gas per non-zero
 * byte — and a client uses an estimate as the transaction's gas limit. Anything
 * in NEITHER table is refused by the unknown-fork guard in `connect` below, which
 * is what keeps that unreachable today. Gate the term the way EIP-3860's is gated
 * first, then move the entry; the clause-(b) assertions in
 * `test/revm-engine.spec.ts` measure that boundary from both sides and will fail
 * the build otherwise. See {@link WASM_REFUSED_HARDFORKS} and
 * `docs/adr/0008-the-revm-engine-admits-only-hardforks-it-can-cost.md`.
 * Anything not in either table is refused by name.
 *
 * FROZEN, AND NOT MERELY `Readonly`. The type annotation is erased at runtime, so
 * until this was frozen a consumer could re-admit a refused fork with a single
 * assignment through the export (`WASM_SPEC_BY_HARDFORK.prague = 'PRAGUE'`) and
 * `connect` below would wave it through — an `eth_estimateGas` revm itself then
 * rejects (`GasFloorMoreThanGasLimit`). A guard a stray assignment removes is
 * weaker than it reads, and these tables are PUBLIC (as `REVM_*` and `EVM2_*`) precisely so the admitted set
 * can be read without provoking a throw, which is a reading surface, not an
 * editing one. The freeze is shallow and that is total here: every value is a
 * string. Asserted in `test/revm-engine.spec.ts` as a RUNTIME property (both
 * tables frozen, a re-admitting edit leaves them unchanged, and the guard still
 * refuses the fork afterwards), because a type cannot be measured.
 *
 * THE DECISION UNDER THAT, since the alternative was live: freezing is enough,
 * and `connect` deliberately keeps reading these objects rather than a snapshot
 * taken at module load. A snapshot would make the GUARD robust while leaving the
 * EXPORT a lie — a consumer who assigned `prague` would read a table saying
 * `prague` is served while every read of it was refused, i.e. two answers to the
 * one question these exports exist to answer. It would also fork the truth in
 * two: the table a reader inspects and the table the guard consults, kept in step
 * by nothing. Freezing removes the divergence at its source instead of tolerating
 * it, and it fails at the CONSUMER's own line (a `TypeError` under strict mode,
 * a dropped write under sloppy mode) rather than silently somewhere else. If a
 * later table ever has to be built at runtime rather than written literally here,
 * freeze it at the end of construction; do not reach for the snapshot.
 */
export const WASM_SPEC_BY_HARDFORK: Readonly<Record<string, SpecName>> =
	Object.freeze({
		berlin: 'BERLIN',
		london: 'LONDON',
		paris: 'MERGE',
		shanghai: 'SHANGHAI',
		cancun: 'CANCUN',
		prague: 'PRAGUE',
		osaka: 'OSAKA',
	});

/**
 * Hardforks revm HAS a spec for and this engine still refuses, each with the
 * reason quoted verbatim in the refusal.
 *
 * These are the silent-wrong-answer cases: forks at which revm ENFORCES rules
 * the node's own arithmetic does not implement, so `eth_estimateGas` could return
 * a number the engine that produced it would REJECT, and viem uses that number
 * as the transaction's gas limit. A loud refusal at construction is the honest
 * edge (ADR 0004); a plausible estimate is not.
 *
 * To admit one of these, make the node's arithmetic BOTH agree with revm under
 * that spec AND match the protocol at that fork: implement the missing rule in
 * ./intrinsic-gas.ts (or, for a rule about which reads and transactions are
 * admissible rather than a term of the formula, in the node's admission above
 * the seam, as Prague's floor and Osaka's cap are: ADR 0015), then prove it
 * against the engine and move the entry to {@link WASM_SPEC_BY_HARDFORK}.
 * `prague` and `osaka` were here until that work was done; the measurements
 * that kept them here are in `docs/spikes/prague-intrinsic-gas-floor-or-refuse/`.
 *
 * FROZEN for the same reason as {@link WASM_SPEC_BY_HARDFORK}, where the freeze
 * decision (and why the guard reads these objects rather than a load-time
 * snapshot) is recorded: deleting an entry here is the other half of the
 * one-assignment re-admission the freeze exists to refuse.
 */
export const WASM_REFUSED_HARDFORKS: Readonly<Record<string, string>> =
	Object.freeze({
		amsterdam:
			`its gas model is not the one this node's shared intrinsic-gas arithmetic ` +
			`(src/intrinsic-gas.ts) implements: EIP-8037 splits intrinsic gas into a ` +
			`regular and a state dimension with its own cap, and EIP-7976 and EIP-7981 ` +
			`re-price the calldata floor, so eth_estimateGas would return a gas limit ` +
			`computed under Osaka's rules for a chain running Amsterdam's`,
	});

/**
 * The revm-wasm outcome format that carries call recording (`recordCallsTo` in,
 * `recordedCalls` out): revm-wasm 0.6.0, revm-wasm ADR 0007.
 */
const CALL_RECORDING_OUTCOME_FORMAT = 5;

/**
 * THIS ENGINE'S CALL-RECORDING DECLARATION (`Engine.recordsCalls`), decided from
 * the LOADED ARTIFACT when the engine is built, never at the first call, so
 * `connectEngine` checks it at construction (ADR 0018).
 *
 * At or above outcome format {@link CALL_RECORDING_OUTCOME_FORMAT} the
 * engine records: `call` and `transact` pass the request's `recordCallsTo` to
 * revm-wasm and map its `recordedCalls` back. Below it (a consumer who passed
 * their own, older `wasm`) the artifact cannot record at all, and revm-wasm's
 * loader would THROW on `recordCallsTo` rather than return an empty list, so the
 * engine declines and says why: the reason names the outcome format the artifact
 * has and the one console logging needs, and `connectEngine` quotes it verbatim
 * when a console-logging node is refused. A node that does not log never asks,
 * so such an artifact keeps working everywhere else.
 */
function wasmRecordsCalls(
	outcomeFormat: number,
	{id, recordsCallsSince}: WasmEngineIdentity,
): true | {readonly unavailable: string} {
	if (outcomeFormat >= CALL_RECORDING_OUTCOME_FORMAT) return true;
	return {
		unavailable:
			`console logging needs ${id} outcome format ${CALL_RECORDING_OUTCOME_FORMAT} ` +
			`(${id} ${recordsCallsSince} or later); this engine's artifact has outcome format ${outcomeFormat}`,
	};
}

/** The outcome format that carries frames (`recordFrames` in, `recordedFrames` out). */
const FRAME_RECORDING_OUTCOME_FORMAT = 6;

/** Why this engine records no frames, or `undefined`: decided as {@link wasmRecordsCalls} is. */
function cannotRecordFrames(
	outcomeFormat: number,
	{id, name, recordsFramesSince}: WasmEngineIdentity,
): string | undefined {
	if (recordsFramesSince === undefined) return `${name} does not record frames`;
	if (outcomeFormat >= FRAME_RECORDING_OUTCOME_FORMAT) return undefined;
	return (
		`recording frames needs ${id} outcome format ${FRAME_RECORDING_OUTCOME_FORMAT} ` +
		`(${id} ${recordsFramesSince} or later); this engine's artifact has outcome format ${outcomeFormat}`
	);
}

/**
 * The {@link Engine} over a loaded wasm EVM, serving BOTH halves of the seam:
 * `call` for the node's reads and `transact` for the transactions it mines and
 * commits.
 *
 * `evm` must have been created over `store`, which is still UNBOUND at this
 * point: it reads nothing until `connect` binds it, and throws if asked to.
 */
export function createWasmEngine(
	first: Evm,
	store: SimpleStateManagerStore,
	identity: WasmEngineIdentity,
): Engine {
	const {entry, name} = identity;

	let current = first;
	let isSpent = false;
	/**
	 * The instance to use: a NEW ONE after one that threw. A module answers about a
	 * transaction even when it refuses it, so what it throws is a trap, or an error of the
	 * state it reads and writes, which unwinds through it. Either leaves it in the middle,
	 * and it traps on everything it is asked afterwards.
	 */
	const instance = (): Evm => {
		if (isSpent) current = current.sibling();
		isSpent = false;
		return current;
	};
	/** What fails here says nothing about the request: see {@link EngineFailure}. */
	const orFailure = <T>(step: () => T): T => {
		try {
			return step();
		} catch (e) {
			throw new EngineFailure(e);
		}
	};
	const run = <T>(step: (evm: Evm) => T): T =>
		orFailure(() => {
			const evm = instance();
			isSpent = true;
			const result = step(evm);
			isSpent = false;
			return result;
		});

	let spec: SpecName = 'CANCUN';
	let chainId = 1n;
	// THE NODE'S OWN `Common`, captured at connect and passed straight back into
	// the shared `intrinsicGas()` below. Not a hardfork name and not a derived
	// flag: `node.ts` asks the very same instance the very same question when it
	// ADDS the intrinsic gas this engine SUBTRACTS, so the two halves of an
	// `eth_estimateGas` cannot name different forks. See ./intrinsic-gas.ts.
	// (`nodeCommon`, not `common`: inside `call` below, `common` already names the
	// request fields COMMON to `revm.call` and `revm.create`.)
	let nodeCommon: Common | undefined;

	const noFrames = cannotRecordFrames(first.outcomeFormatVersion, identity);
	type Recorded = Pick<Outcome, 'recordedFrames' | 'recordedFramesDropped'>;
	// ANOTHER INSTANCE, over the same store, because recording can exhaust the one it
	// runs on: it needs more of the JavaScript stack per nested call, and an
	// instance that runs out of it can never be used again. This one is made at
	// the first failure and thrown away when it breaks; the node's own is not
	// touched.
	let recorder: Evm | undefined;
	const recordsFrames: FrameRecording =
		noFrames !== undefined
			? {unavailable: noFrames}
			: {
					async call(request) {
						const recorded: Recorded = {};
						try {
							const result = await engine.call(request, recorded);
							return {
								result,
								frames: recorded.recordedFrames ?? [],
								framesDropped: recorded.recordedFramesDropped ?? 0,
							};
						} catch (e) {
							recorder = undefined;
							throw e;
						}
					},
				};

	const engine: Engine & {
		call(
			request: ReadCallRequest,
			recorded?: Recorded,
		): Promise<ReadCallResult>;
	} = {
		id: identity.id,

		// CALL RECORDING, declared from the artifact's outcome format (or refused
		// with the reason why), see {@link wasmRecordsCalls}.
		recordsCalls: wasmRecordsCalls(first.outcomeFormatVersion, identity),
		recordsFrames,

		connect(context: EngineContext): void {
			// A HARDFORK THIS ENGINE CANNOT COST, refused out loud and at construction:
			// revm would run it and charge rules the node's own arithmetic does not
			// implement, and a consumer who asked for revm and silently got something
			// else would measure the wrong thing forever. Unreachable through
			// `createNode()` today (every fork the node offers is admitted), which is
			// the point: it fires the day the node offers a fork this engine has not
			// been costed for, rather than letting `eth_estimateGas` return a number
			// this engine would then reject.
			const hardfork = context.common.hardfork();
			const refused = WASM_REFUSED_HARDFORKS[hardfork];
			if (refused !== undefined) {
				throw new Error(
					`${entry}: the ${name} engine does not admit hardfork '${hardfork}': ` +
						`${refused}. Use a hardfork this engine costs correctly ` +
						`(${Object.keys(WASM_SPEC_BY_HARDFORK).join(', ')}), or the default ` +
						`@ethereumjs/evm engine. See ` +
						`docs/adr/0008-the-revm-engine-admits-only-hardforks-it-can-cost.md.`,
				);
			}
			const mapped = WASM_SPEC_BY_HARDFORK[hardfork];
			if (mapped === undefined) {
				throw new Error(
					`${entry}: no ${name} spec is known for hardfork '${hardfork}'. ` +
						`Running a read on a different fork from the transactions would charge ` +
						`different gas without saying so.`,
				);
			}
			spec = mapped;
			chainId = context.common.chainId();
			nodeCommon = context.common;
			// The one cast: `StateManagerInterface` does not declare the stacks, but
			// every node's state manager IS its `OverlayStorageStateManager`. Cast to the REAL
			// type (never to `any`) so every field access below is still typechecked and
			// a rename in `@ethereumjs/statemanager` — or in our own state manager — is a
			// compile error here. `bind` also asserts the shape at runtime, which is the
			// half the compiler cannot see.
			store.bind(
				context.stateManager as unknown as OverlayStorageStateManager,
				{
					blockHash: context.getBlockHash,
				},
			);
		},

		async call(
			request: ReadCallRequest,
			// Not the seam's: `recordsFrames` passes it, to have the frames put in it.
			recorded?: Recorded,
		): Promise<ReadCallResult> {
			// Same shape as the store's own unbound guard (./revm-state-store.ts): an
			// engine used without a node has no fork to cost against, and guessing one
			// would answer with an estimate computed under rules the caller never chose.
			if (nodeCommon === undefined) {
				throw new Error(
					`${entry}: the engine was asked for a read before connect() ` +
						'bound it to a node, so it has no hardfork to compute intrinsic gas at. ' +
						'Pass the engine to createNode() before using it.',
				);
			}
			store.beginExecution();
			const isCreate = request.to === undefined;
			const intrinsic = intrinsicGas(request.data, isCreate, nodeCommon);
			const header = request.block.header;

			// GAS BUDGETS, and why they are not the obvious mapping. The node hands an
			// engine the gas available to EXECUTION (it adds intrinsic gas itself, on
			// top of what the engine reports), and `@ethereumjs/evm`'s `runCall` gives
			// all of it to execution because it charges no intrinsic gas. revm charges
			// intrinsic out of the TRANSACTION gas limit, so the equivalent budget is
			// `request.gasLimit + intrinsic`, passed WHOLE: `disableBlockGasLimit`
			// below removes the block-limit check that used to force a cap here
			// (`CallerGasLimitMoreThanBlock`), and with it the divergence window where
			// a call needing within `intrinsic` gas of the entire block gas limit ran
			// out of gas on revm and completed on the default engine.
			const gasLimit = request.gasLimit + intrinsic;
			const block = blockEnvOf(request.block);

			const common = {
				from: request.from.bytes,
				data: request.data,
				value: request.value,
				gasLimit,
				spec,
				chainId,
				block,
				// THE SIMULATION SWITCHES, and they are the whole reason this engine can
				// pass an honest block environment. Each one turns off a TRANSACTION
				// validity rule that a READ is not subject to, and every real client
				// turns the same ones off to serve `eth_call`:
				//
				//  disableBaseFee       the read's gas price is 0 and the block's base
				//                       fee is not (`GasPriceLessThanBasefee`). This is
				//                       ALSO what keeps a read from an unfunded address
				//                       working, see `disableBalanceCheck` below;
				//  disableBlockGasLimit a read can be handed a gas budget EQUAL to the
				//                       block gas limit, on any node: that is what
				//                       `DEFAULT_READ_BUDGET` does on a default node (the
				//                       two numbers coincide at 30,000,000, and are still
				//                       decided apart, see src/node.ts), and an explicit
				//                       `gas` argument does it whatever `blockGasLimit`
				//                       is. revm then charges intrinsic gas out of the
				//                       transaction limit while `@ethereumjs/evm`'s
				//                       `runCall` charges none, so the equivalent budget
				//                       is `gasLimit + intrinsic`, which is over the
				//                       block limit by exactly `intrinsic`
				//                       (`CallerGasLimitMoreThanBlock`). READ PATH ONLY,
				//                       and NOT made removable by the node now enforcing
				//                       that limit: what it enforces is a rule about a
				//                       transaction being MINED (`transact` below, and
				//                       `refuseIfOverBlockGasLimit` in ./node.ts ahead of
				//                       it), and a read is not mined;
				//  disableTxGasLimitCap EIP-7825 (Osaka on) caps a TRANSACTION's gas limit
				//                       at 16,777,216, and revm applies it to every
				//                       execution. A read is not a transaction: geth skips
				//                       the cap for `eth_call` (and keeps it for
				//                       `eth_estimateGas`, which the node caps itself), and
				//                       `@ethereumjs/evm`'s `runCall` never enforced it, so
				//                       without this the node's default 30,000,000 budget
				//                       is refused here and runs on the default engine. It
				//                       lifts ONLY the cap: EIP-7623's calldata floor is
				//                       still enforced, which is why the node refuses a
				//                       read below the floor itself (ADR 0015). Needs
				//                       `revm-wasm@0.5.0`; a no-op before Osaka;
				//  disableEip3607       EIP-3607 rejects a caller that holds code, which
				//                       is a rule about SENDING a transaction. Simulating
				//                       from a contract address is ordinary practice
				//                       (smart accounts, ERC-4337, multicall
				//                       aggregators), and `@ethereumjs/evm`'s `runCall`
				//                       never enforced it, so without this the two
				//                       engines disagree about whether the call runs.
				//
				// THEY BELONG TO THIS METHOD AND TO NOTHING ELSE (but `disableEip3607`, for an
				// impersonated contract: see `transact`). `revm-wasm` REFUSES to
				// combine any of them with committing (a committed transaction from a
				// contract address is one the chain would reject), so `transact` below must
				// not reach for them — and a `commit:false` simulation that copied this
				// object would run a transaction with relaxed VALIDITY and no field of the
				// result would show it. `test/revm-engine.spec.ts` asserts their ABSENCE on
				// the transaction path rather than trusting this comment.
				//
				// AND THE ONE THAT IS DELIBERATELY NOT SET: `disableBalanceCheck`.
				// Relaxing a TRANSACTION's validity rules must not relax the VALUE
				// TRANSFER. geth's `eth_call` skips the fee checks and still fails an
				// unaffordable value with `ErrInsufficientBalance`, and
				// `@ethereumjs/evm` agrees (`_reduceSenderBalance` throws
				// `insufficient balance`). The switch would raise the caller's balance
				// to at least `value`, so a value-bearing read would succeed here and
				// fail on the default engine: the same class of lie as the zeroed base
				// fee, and just as invisible to a gas bar, since a rejected read charges
				// no gas at all.
				//
				// It is not needed for the property it was taken for, and that is
				// MEASURED, not assumed (probe + numbers:
				// docs/spikes/revm-wasm-upgrade-honest-block-environment/). A read has no
				// gas price (`ReadCallRequest` carries none, so it is 0), which reduces
				// revm's demand from `gasLimit * gasPrice + value` to exactly `value`.
				// A zero-value read from an address holding no ether (the node defaults
				// `from` to the zero address) therefore passes the check untouched, and
				// the only case the switch would change is precisely the one that must
				// fail. If a gas price is ever plumbed into a read, revisit this: the
				// answer is then `disableBaseFee`-style relief for the FEE half only,
				// never a fabricated balance.
				disableBaseFee: true,
				disableBlockGasLimit: true,
				disableTxGasLimitCap: true,
				disableEip3607: true,
				// Logs and the post-state map are not part of a read's answer, and
				// building them costs ~0.9 microseconds per call.
				returnState: false,
				// Console logging's observation (ADR 0018): revm-wasm records the
				// input of every frame running this address's code, and changes
				// nothing about the execution. Allowed with `returnState: false`.
				...recordCallsToOf(request.recordCallsTo),
				...(recorded && {recordFrames: true}),
			};

			// A CREATE-shaped read (`eth_estimateGas` for a deployment) has to go
			// through `create`, where `data` is init code — `call` would treat it as
			// calldata to the zero address and return a plausible, wrong estimate.
			// `commit: false` + `checkNonce: false` make it the simulation `eth_call`
			// semantics ask for. They are stated EXPLICITLY here because `create`
			// defaults BOTH the other way (it is a transaction entry point), which is
			// the mirror image of `transact` below, where both defaults are what a
			// transaction wants and passing either would be a value a refactor can flip.
			const read = (on: Evm) =>
				isCreate
					? on.create({...common, commit: false, checkNonce: false})
					: on.call({...common, to: request.to!.bytes});
			const outcome = recorded
				? read((recorder ??= current.sibling()))
				: run(read);
			if (recorded) Object.assign(recorded, outcome);

			// A REJECTION IS NOT A REVERT, and the difference decides what this read
			// hands back. revm reports a transaction it refused BEFORE execution as
			// `status: 'validation-error'` and REUSES the outcome's return-data slot for
			// the `InvalidTransaction` variant's text, so `outcome.returnData` is then
			// the UTF-8 of `Transaction(LackOfFundForMaxFee { fee: 1, balance: 0 })` —
			// not bytes any callee produced, because no callee ran. Forwarding it made
			// `node.ts` throw `RpcError(3, 'execution reverted', '0x5472616e…')`, and
			// `data` on that error means ONE thing to a client: the callee's revert
			// payload, which viem tries to decode as a revert reason. The default
			// `@ethereumjs/evm` engine returns nothing for the same call, so this was
			// also the last known behavioural divergence between the two engines on the
			// forks this one admits.
			//
			// THE DISTINCTION IS REVM'S OWN, not a substring of its message: `status`
			// separates a rejection (`validation-error`, zero gas, nothing executed)
			// from a REVERT or a HALT, and `outcome.error` is defined for the first and
			// only the first. Measured across all four statuses, including a callee that
			// reverts WITH data while the transfer is unaffordable, in
			// `docs/spikes/stop-forwarding-revms-validation-error-text-as-eth-call-return-data/`.
			// A REVERT KEEPS ITS BYTES: a contract that reverted with a reason produced
			// an ANSWER, and it must arrive on both engines alike.
			//
			// THE EXPLANATION IS NOT THROWN AWAY, it MOVES: revm is the only party that
			// knows why it refused, so its text goes verbatim into the seam result's
			// `error` — the same field the default engine puts `insufficient balance`
			// in, and a place nothing can decode as a contract's revert reason.
			const rejected = outcome.status === 'validation-error';

			// EXECUTION gas, matching what `@ethereumjs/evm` reports: gas spent BEFORE
			// refunds (revm's `gasUsed` is net of them, `totalGasSpent` is not), less
			// the intrinsic gas the node adds back itself.
			const spent = outcome.totalGasSpent;
			return {
				returnValue: rejected ? NO_RETURN_DATA : outcome.returnData,
				executionGasUsed: spent > intrinsic ? spent - intrinsic : 0n,
				error: outcome.success
					? undefined
					: rejected
						? rejectionMessage(outcome.error, identity)
						: (outcome.error ?? `${name} ${outcome.status}`),
				// Present exactly when requested; a read refused by validation
				// reports an EMPTY list (nothing ran), as the default engine does.
				...recordedCallsOf(outcome),
			};
		},

		async transact(request: TransactionRequest): Promise<TransactionResult> {
			store.beginExecution();
			const {tx} = request;

			// THE SENDER IS THE SEAM'S VALUE, and this engine must never derive one of
			// its own — not by `Revm#recoverSigner`, and not by asking the transaction
			// (`tx.getSenderAddress()`), which recovers too. `senderMode:'trusted'`
			// exists so that the CLAIMED sender may differ from the recoverable one (see
			// `parseTx` in ./node.ts and ADR 0002), so either would execute the
			// transaction as the WRONG address, charge that account, advance its nonce
			// and hand back a receipt that looks completely right. revm agrees by
			// construction: `transact` takes `from` directly and recovers nothing.
			const sender = request.sender.bytes;
			const options: ExecuteOptions = {
				...transactionOptionsOf(tx, sender, request.block),
				spec,
				chainId,
				// Console logging's observation (ADR 0018), the one option this path
				// shares with the read path: it changes no validity rule and nothing
				// about the execution, and revm-wasm allows it with committing.
				...recordCallsToOf(request.recordCallsTo),
				// AND NOTHING ELSE (but the observation just above). No `commit` (it defaults to committing, which is what
				// this method IS), no `returnState` (the logs, the bloom and the account
				// changes are all part of a transaction's answer, and `returnState:false`
				// cannot be combined with committing anyway), and above all NONE of the
				// read path's simulation switches: `disableBaseFee`,
				// `disableBlockGasLimit`, `disableTxGasLimitCap`, `disableEip3607` and
				// `disableBalanceCheck` each
				// relax a transaction's VALIDITY, and a transaction that runs with them
				// relaxed is not a transaction. `revm-wasm` refuses to combine them with
				// committing, so copying the read path's options object here would throw
				// rather than lie — but that is the binding protecting us, not a design,
				// and the absence is asserted in `test/revm-engine.spec.ts`.
				//
				// THE ONE CONSEQUENCE THAT USED TO BE AN ASYMMETRY, now settled: this
				// engine rejects a transaction whose gas limit exceeds the block's
				// (`Transaction(CallerGasLimitMoreThanBlock)`) because it cannot relax that
				// rule while committing, and the default engine used to ACCEPT the same
				// transaction because it passed `skipBlockGasLimitValidation` to `runTx`.
				// That flag is gone (./engine.ts): both engines enforce the block's limit,
				// and a consumer who wants a bigger one raises `blockGasLimit` so the block
				// REALLY is bigger, which this engine honours by construction, since the
				// limit it validates against is the one in `block` just above. The node
				// refuses such a transaction before it reaches either engine, in words that
				// name the knob (`refuseIfOverBlockGasLimit` in ./node.ts); this rejection
				// is the backstop under it, in revm's own vocabulary.
			};

			// A DEPLOYMENT GOES THROUGH `create`, where `data` is INIT CODE: `transact`
			// would treat it as calldata to the zero address, mine a receipt with no
			// contract address and deploy nothing — measured, before this branch existed.
			// Same split as the read half makes for a CREATE-shaped estimate, and for the
			// same reason. BOTH entry points commit and check the nonce by default, which
			// is why neither is mentioned in `options`.
			// AN IMPERSONATED CONTRACT is the one exception to "nothing else" above. The
			// binding does not commit with EIP-3607 off, so the transaction is executed
			// without committing and the store applies what it changed. Every other rule
			// of a transaction is still checked, the nonce included.
			const sent: ExecuteOptions = request.allowContractSender
				? {...options, commit: false, disableEip3607: true}
				: options;
			const outcome = run((evm) =>
				tx.to === undefined
					? evm.create(sent)
					: evm.transact({...sent, to: tx.to.bytes}),
			);

			// A TRANSACTION THAT NEVER RAN IS NOT A RECEIPT. revm reports an invalid
			// transaction as an OUTCOME (`status: 'validation-error'`, zero gas, nothing
			// committed) where `runTx` THROWS, and the node's mining path is written
			// against the throwing shape: `eth_sendRawTransaction` must fail rather than
			// mine a block containing a zero-gas receipt for a transaction that was
			// rejected. So this converts. The MESSAGE is revm's own, verbatim, because
			// it is the only thing that knows why (`NonceTooLow { tx: 0, state: 1 }`).
			//
			// IT IS A BACKSTOP NOW, NOT THE ANSWER A CALLER GETS. The node refuses a
			// replayed nonce, an unreachable nonce, an unaffordable transaction, a sender
			// that holds code (EIP-3607), a fee below the base fee and a gas limit below
			// intrinsic gas ITSELF, above the seam and before this method is called
			// (`refuseIfSenderCannotSend`, `refuseIfBelowBaseFee` and
			// `refuseIfBelowIntrinsicGas` in ./node.ts), because those are the same rules
			// on every engine and only the node can state them in one vocabulary. What
			// still reaches this line is a cause the node does not pre-check: a type-3
			// transaction's blob fee, anything a later revm adds. For those, revm's own
			// words are the only ones there are.
			if (outcome.status === 'validation-error') {
				throw new Error(
					`${entry}: the transaction is invalid and was NOT executed: ` +
						`${outcome.error ?? `${name} reported no reason`}`,
				);
			}

			if (request.allowContractSender)
				orFailure(() => store.apply(outcome.stateChanges!));

			const created = createdAddressOf(outcome, tx, sender);
			return {
				status: outcome.success ? 1 : 0,
				// `gasUsed`, NOT `totalGasSpent`, and the two are different fields with
				// different meanings on this outcome: `gasUsed` is NET of refunds and
				// `totalGasSpent` is the gross number before them. A receipt reports the
				// net one — it is what the sender paid for, and what `@ethereumjs/vm`'s
				// `totalGasSpent` (confusingly) already is, since `runTx` subtracts the
				// refund from it before returning. THE READ PATH ABOVE TAKES THE OTHER
				// ONE, deliberately: a read has no refund and `eth_estimateGas` wants the
				// gross figure. Copying that mapping down here would put gas BEFORE
				// refunds on every receipt, which a value transfer (zero refund) cannot
				// detect — measured: a storage-clearing transaction reports
				// `totalGasSpent` 26004, `gasRefunded` 4800 and `gasUsed` 21204
				// (docs/spikes/revm-executes-the-first-transaction-with-commit/).
				gasUsed: outcome.gasUsed,
				// revm's OWN `Transaction::effective_gas_price`, not a second
				// implementation of `min(maxFee, baseFee + tip)`: the engine that charged
				// the sender is the engine that reports what it charged.
				effectiveGasPrice: outcome.effectiveGasPrice,
				// Emission order, reverted frames already excluded by revm.
				logs: outcome.logs ?? [],
				// ALWAYS 256 BYTES HERE, and that is the package's decoder doing work:
				// the wire format OMITS the bloom when the log count is zero, and the
				// decoder materialises the all-zero one. A hand-rolled reader of the blob
				// would either mis-parse everything after it or hand the node a 0-byte
				// `logsBloom`, which is why this path uses `revm-wasm`'s own decoder.
				logsBloom: outcome.logsBloom ?? EMPTY_BLOOM,
				...(created !== undefined ? {createdAddress: created} : {}),
				...recordedCallsOf(outcome),
			};
		},

		/**
		 * THE secp256k1 THIS MODULE WAS ALREADY CARRYING, lent to the node for
		 * `senderMode:'recover'`. It is the `0x01` precompile's own k256, reached
		 * with no database, no gas limit, no block environment and no journal — which
		 * is what makes it callable BEFORE `connect`, and before a transaction has
		 * anything to run against. Zero additional bytes: this code is in the module
		 * whether the node calls it or not.
		 *
		 * IT IS THE RAW CURVE OPERATION AND NOTHING ELSE, deliberately. The node
		 * hands over a message hash and a 0/1 recovery id — never the wire's `v` —
		 * and keeps every protocol rule on its own side, EIP-2's low-`s` rule
		 * especially: the precompile NORMALISES a high-`s` signature and returns an
		 * address, correctly, since EIP-2 constrains transactions rather than the
		 * precompile. An engine that added that opinion here would make the same
		 * transaction valid on one engine and invalid on the other. See
		 * `Engine.ecrecover` in ./types.ts and ../src/sender-recovery.ts.
		 *
		 * `revm-wasm`'s `recoverSigner` takes `v` as the recovery byte and answers
		 * `undefined` when the signature recovers to nothing, which is exactly the
		 * seam's contract, so this is a rename and not an adapter.
		 */
		ecrecover(
			hash: Uint8Array,
			recoveryId: number,
			r: Uint8Array,
			s: Uint8Array,
		): Uint8Array | undefined {
			return instance().recoverSigner({hash, v: recoveryId, r, s});
		},
	};
	return engine;
}

/**
 * The seam's `recordCallsTo` as revm-wasm's option: an empty object when the
 * request did not ask, so a request without it is byte-for-byte the request it
 * was before call recording existed.
 */
function recordCallsToOf(target: {readonly bytes: Uint8Array} | undefined): {
	recordCallsTo?: Uint8Array;
} {
	return target === undefined ? {} : {recordCallsTo: target.bytes};
}

/**
 * revm-wasm's `recordedCalls` as the seam's field: PASSED THROUGH, present
 * exactly when revm-wasm reports it, which is exactly when the request set
 * `recordCallsTo`. Never defaulted to an empty list here: an artifact that was
 * asked and answered nothing must reach the node's guard (`recordedCallsOf` in
 * ./node.ts), which throws, rather than deliver a silent empty log.
 */
function recordedCallsOf(outcome: Outcome): {
	recordedCalls?: readonly Uint8Array[];
} {
	return outcome.recordedCalls === undefined
		? {}
		: {recordedCalls: outcome.recordedCalls};
}

/**
 * A MINED TRANSACTION, as evm-wasm-loader takes it, but for its `to` and the fork. ONE
 * mapping for `transact` above and for `webevm/debug-trace`, which has to run the
 * transaction again exactly as it ran.
 */
export function transactionOptionsOf(
	transaction: TypedTransaction,
	sender: Uint8Array,
	block: Block,
): ExecuteOptions {
	const tx = transaction as TransactionFields;
	return {
		from: sender,
		data: tx.data ?? EMPTY_DATA,
		value: tx.value ?? 0n,
		gasLimit: tx.gasLimit,
		// THE NONCE IS SUPPLIED AND THE CHECK IS NOT MENTIONED. `Revm#transact`
		// and `Revm#create` default `checkNonce` ON precisely because a caller who
		// forgets it gets a silently replayable transaction, and the node's
		// callers must not be able to reach that choice at all: it is decided by
		// WHICH METHOD OF THIS ENGINE was called (story 10 of the spec), so there
		// is no `checkNonce` here to flip and no option on
		// `TransactionRequest` to pass one through.
		nonce: tx.nonce,
		...feesOf(tx),
		// EIP-2930/1559 access list, in revm's own shape. Charged and warmed by
		// revm; the node does not price it. DROPPING it is not caught by a
		// cross-engine gas diff alone, because a list the node also failed to charge
		// on the other engine AGREES: that run is in
		// `docs/spikes/eip-2930-access-lists-are-charged-and-warmed/measurements.md`,
		// with an empty `mismatches` beside seven wrong gas figures. What catches it
		// is absolute and lives in `test/revm-access-list.spec.ts`: the same
		// transaction WITH the list and with an EMPTY one, held to the protocol's own
		// arithmetic on both engines. Listing an entry the transaction touches is 100
		// gas CHEAPER (charged 2,400/1,900, warmed for 2,500/2,000); listing entries
		// it never touches is +6,200 exactly; a dropped list is 0.
		...(tx.accessList !== undefined && tx.accessList.length > 0
			? {
					accessList: tx.accessList.map(([address, storageKeys]) => ({
						address,
						storageKeys,
					})),
				}
			: {}),
		// EIP-7702's authorization list (a type-4 transaction, Prague on), in
		// revm's shape. revm recovers each authority and applies the delegations
		// itself, exactly as `runTx` does on the default engine: an authorization
		// is a SIGNATURE inside the transaction, not its sender, so recovering it
		// is execution and not sender derivation, and the seam carries the list
		// on the transaction rather than as a node-decided value.
		...authorizationsOf(tx),
		// NOT MAPPED, and named so it is a known gap rather than an oversight:
		// EIP-4844's `blobVersionedHashes` / `maxFeePerBlobGas` (a type-3
		// transaction). The type-3 receipt is incomplete on BOTH engines
		// (`blobGasUsed` / `blobGasPrice` are absent from the seam's result
		// altogether), and that limitation is documented where it would be met
		// by `document-the-type-3-receipt-gap-where-it-would-be-met`.
		block: blockEnvOf(block),
	};
}

/** Calldata for a transaction that carries none. */
const EMPTY_DATA = /* @__PURE__ */ new Uint8Array();
/**
 * What a read that was REJECTED before execution returns: nothing at all, which
 * is what the default `@ethereumjs/evm` engine returns for the same call. Its
 * own constant rather than {@link EMPTY_DATA} because the two say different
 * things (calldata nobody sent, versus an answer nobody produced) and a later
 * change to either must not silently move the other.
 */
const NO_RETURN_DATA = /* @__PURE__ */ new Uint8Array();
/** The bloom of no logs, for the impossible case where the decoder omits it. */
const EMPTY_BLOOM = /* @__PURE__ */ new Uint8Array(256);

/**
 * What a read REFUSED before execution says, in the node's own honest-edge voice
 * with revm's reason quoted verbatim inside it.
 *
 * SAME SHAPE AS `transact`'s rejection message above, deliberately: both are
 * "revm would not run this at all", and a reader who has met one should not have
 * to learn a second sentence for the other.
 *
 * REVM'S WORDS ARE QUOTED, NOT TRANSLATED. That vocabulary now EXISTS — `nonce
 * too low`, `nonce too high`, `insufficient funds for gas * price + value`,
 * `intrinsic gas too low`, geth's phrasing so a client recognises it — and it
 * lives in exactly ONE place: `src/node.ts`, ABOVE the seam, where the node
 * refuses a transaction before any engine sees it. It is deliberately not
 * reached for here, and the reason is not tidiness: a READ IS NOT A
 * TRANSACTION. `call` relaxes a transaction's validity rules on purpose (base
 * fee, block gas limit, EIP-3607), so there is no pre-flight above it to speak
 * that vocabulary and nothing here to translate INTO it — the one rule a read
 * keeps is the value transfer, and it is the engine, not this wrapper, that
 * knows whether the shortfall was the value, the fee or the gas. Building a
 * second, read-only half of the vocabulary here would fork it in two.
 *
 * IT DOES NOT BECOME AN RPC MESSAGE, and that is the point of the seam: `node.ts`
 * flattens EVERY engine failure into `RpcError(3, 'execution reverted')` on both
 * engines, so this text lives exactly where `@ethereumjs/evm`'s
 * `insufficient balance` lives — on {@link ReadCallResult.error}, readable by
 * anything holding the engine, and identical in KIND across engines. Surfacing
 * it in the RPC message instead would put a per-engine sentence back on the wire
 * and re-create, one field over, the divergence this change removes.
 */
function rejectionMessage(
	reason: string | undefined,
	{entry, name}: WasmEngineIdentity,
): string {
	return (
		`${entry}: the call is invalid and was NOT executed: ` +
		`${reason ?? `${name} reported no reason`}. Nothing ran, so this is a refusal ` +
		`rather than a revert and there is no return data to decode — correct the ` +
		`request itself (its sender, its value or its gas) rather than looking for a ` +
		`revert reason.`
	);
}

/**
 * The transaction fields this engine reads, named once.
 *
 * `TypedTransaction` is a UNION of five classes and the fee fields exist on
 * different members of it (`gasPrice` on legacy and EIP-2930, `maxFeePerGas` on
 * the 1559 family), so reading them off the union directly does not typecheck and
 * reading them off `any` typechecks anything. This is the narrow middle: exactly
 * the fields that are read, all optional, so a missing one is a branch rather
 * than a runtime surprise.
 */
interface TransactionFields {
	readonly to?: {readonly bytes: Uint8Array};
	readonly data?: Uint8Array;
	readonly value?: bigint;
	readonly gasLimit: bigint;
	readonly nonce: bigint;
	readonly gasPrice?: bigint;
	readonly maxFeePerGas?: bigint;
	readonly maxPriorityFeePerGas?: bigint;
	readonly accessList?: readonly [Uint8Array, Uint8Array[]][];
	/** EIP-7702: `[chainId, address, nonce, yParity, r, s]`, each as RLP bytes. */
	readonly authorizationList?: readonly Uint8Array[][];
}

/**
 * A type-4 transaction's authorization list, as revm takes it: the RLP byte
 * fields `@ethereumjs/tx` holds, decoded into numbers and 32-byte signature
 * halves. An empty object for every other transaction type, so the spread above
 * adds nothing to a transaction that has no list. Nothing is validated here: an
 * entry with a wrong chain id, a stale nonce or a bad signature is SKIPPED by revm
 * during execution, as EIP-7702 requires, never refused by the host.
 */
function authorizationsOf(tx: TransactionFields): {
	authorizationList?: Authorization[];
} {
	const list = tx.authorizationList;
	if (list === undefined) return {};
	return {
		authorizationList: list.map(([chainId, address, nonce, yParity, r, s]) => ({
			chainId: bytesToBigInt(chainId),
			address,
			nonce: bytesToBigInt(nonce),
			yParity: Number(bytesToBigInt(yParity)),
			r: setLengthLeft(r, 32),
			s: setLengthLeft(s, 32),
		})),
	};
}

/**
 * The node's block, as revm's block environment. ONE mapping, shared by both
 * operations, because a read and a transaction observe the SAME block and an
 * engine that described it two ways could disagree with itself about `BASEFEE`.
 *
 * THE NODE'S REAL VALUES, never convenient ones. `BASEFEE` inside a contract
 * must report the block the node actually has; on the read path the validation
 * the real base fee would otherwise trip is turned off explicitly
 * (`disableBaseFee`) rather than bought with a zeroed base fee, which is a lie
 * the contract sees.
 *
 * PREVRANDAO is read off `mixHash`. Post-Merge it IS `mixHash` (the node writes
 * `NodeOptions.blockEnv.prevRandao` there and pins difficulty to 0), and the
 * `prevRandao` getter THROWS on a pre-Merge fork — which stopped being belt and
 * braces the moment `berlin` and `london` were admitted.
 */
export function blockEnvOf(block: Block): BlockEnv {
	const header = block.header;
	return {
		number: header.number,
		timestamp: header.timestamp,
		gasLimit: header.gasLimit,
		coinbase: header.coinbase.bytes,
		baseFeePerGas: header.baseFeePerGas ?? 0n,
		prevRandao: header.mixHash,
		...(header.excessBlobGas !== undefined
			? {excessBlobGas: header.excessBlobGas}
			: {}),
	};
}

/**
 * The transaction's fee fields, in revm's vocabulary.
 *
 * revm keeps `gasPrice` and `maxFeePerGas` in ONE field and derives the EIP-2718
 * transaction type from which fields are present, so the two families are passed
 * as the two families and the type is left to the binding — whose own
 * documentation says the derivation is the part most easily got wrong by hand.
 * The PRESENCE of `maxPriorityFeePerGas` is what makes it derive a 1559-family
 * transaction, so an undefined one is not the same as a zero one.
 */
function feesOf(tx: TransactionFields): {
	gasPrice?: bigint;
	maxFeePerGas?: bigint;
	maxPriorityFeePerGas?: bigint;
} {
	if (tx.maxFeePerGas !== undefined) {
		return {
			maxFeePerGas: tx.maxFeePerGas,
			maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n,
		};
	}
	return {gasPrice: tx.gasPrice ?? 0n};
}

/**
 * The address a TOP-LEVEL creation produced, derived rather than reported — and
 * the ONE place that derivation lives.
 *
 * revm's outcome has no created-address field, so it comes out of the account
 * changes: the entry flagged `created`. THAT IS AMBIGUOUS THE MOMENT A
 * TRANSACTION PERFORMS NESTED CREATIONS, because every one of them is flagged the
 * same way, and the receipt's `contractAddress` names only the top-level one. Two
 * things narrow it here:
 *
 *  1. a transaction with a `to` creates nothing AT THE TOP LEVEL, whatever it
 *     creates inside, so it has no `contractAddress` at all;
 *  2. among several created entries, the top-level one is the address the
 *     PROTOCOL says a creation transaction produces, `keccak(rlp(sender, nonce))`
 *     — which `@ethereumjs/util` already computes, and which is unambiguous
 *     because a transaction's own creation is always a plain CREATE.
 *
 * The nested case is DISCHARGED, on a transaction that actually performs one:
 * `test/revm-post-state.spec.ts` sends a creation whose init code CREATEs a
 * child, so TWO account changes arrive flagged `created`, and asserts that the
 * receipt's `contractAddress` is the top-level address on BOTH engines and is
 * NOT the child's. Taking `created[0]` passes every simple deploy and fails
 * there.
 */
function createdAddressOf(
	outcome: Outcome,
	tx: TransactionFields,
	sender: Uint8Array,
): Uint8Array | undefined {
	if (tx.to !== undefined) return undefined;
	const created = (outcome.stateChanges ?? []).filter((c) => c.created);
	if (created.length <= 1) return created[0]?.address;
	const topLevel = generateAddress(sender, bigIntToBytes(tx.nonce));
	return created.find((c) => equalsBytes(c.address, topLevel))?.address;
}
