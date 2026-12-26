/**
 * trace-failures.ts: `webevm/trace-failures`, WHAT RAN when a read or an
 * estimate failed, for a caller that explains the failure.
 *
 * ```ts
 * import {createNode, RpcError} from 'webevm';
 * import {createEvm2Engine} from 'webevm/evm2';
 * import {traceFailures} from 'webevm/trace-failures';
 *
 * const node = await createNode({
 * 	engine: await createEvm2Engine({wasm}),
 * 	traceFailures: traceFailures(),
 * });
 * try {
 * 	await node.request({method: 'eth_call', params: [call, 'latest']});
 * } catch (e) {
 * 	if (e instanceof RpcError) e.trace?.frames; // every call, how each ended, and where
 * }
 * ```
 *
 * FACTS, NOT AN EXPLANATION. The node knows no ABI and no source (ADR 0021), so
 * a {@link FailureTrace} says which frames ran, how each ended and at which
 * program counters. Turning those into Solidity lines and a reason is the
 * caller's, with its own compiler output.
 *
 * A SECOND RUN, ONLY OF WHAT FAILED. The node runs a failed read once more, in
 * the same block and on the same state, with recording on. So a read that
 * succeeds costs nothing, and the first run is untouched. The second run writes
 * nothing, moves no clock and delivers no `console.log` entry.
 *
 * NEVER IN THE WAY. Whatever goes wrong here, and any second run that did not
 * end as the first, leaves the error without a `trace`: the failure the caller
 * asked about is never replaced (ADR 0023).
 *
 * IN ITS OWN ENTRY POINT, like `webevm/console-log`: the core imports this
 * module by type only, so an app that does not ask ships none of it.
 */
import type {Common} from '@ethereumjs/common';
import {bytesToHex, equalsBytes} from '@ethereumjs/util';
import {
	accessListGas,
	authorizationListGas,
	calldataFloorGas,
	intrinsicGas as intrinsicGasOf,
} from './intrinsic-gas.js';
import type {
	Engine,
	ReadCallRequest,
	ReadCallResult,
	RecordedFrame,
	RpcError,
} from './types.js';

type Hex = `0x${string}`;

/**
 * Why a frame failed, in one vocabulary for every engine. The engine's own words
 * are in {@link TraceFrame.stop}. `'other'` is anything not named here.
 */
export type FrameFailure =
	| 'revert'
	| 'out-of-gas'
	/** The designated `INVALID` (0xfe): `assert` before Solidity 0.8, and inline assembly. */
	| 'invalid'
	| 'unknown-opcode'
	| 'invalid-jump'
	/** A state change inside a STATICCALL. */
	| 'static-call-violation'
	/** Refused before it ran: a value its caller does not have. */
	| 'insufficient-balance'
	/** Refused before it ran: more than 1024 calls deep. */
	| 'call-too-deep'
	/** A create whose code is over the size limit, or starts with 0xef. */
	| 'code-rejected'
	| 'create-collision'
	| 'other';

/** One call or create of the failed execution. */
export interface TraceFrame {
	readonly kind: RecordedFrame['kind'];
	/** 0 for the request's own frame. Its parent is the closest frame before it with a smaller depth. */
	readonly depth: number;
	readonly from: Hex;
	/** The account it runs as. For a create, the address the contract has, or would have had. */
	readonly to: Hex;
	/** What was called. Not `to` for a DELEGATECALL or a CALLCODE. */
	readonly callTarget: Hex;
	/** The account whose code ran: {@link callTarget}, or what an EIP-7702 account delegates to. */
	readonly codeAddress: Hex;
	readonly value: bigint;
	readonly gasLimit: bigint;
	readonly gasUsed: bigint;
	/** Calldata, or a create's init code. */
	readonly input: Hex;
	/** Return data, revert data, or a create's deployed code. */
	readonly output: Hex;
	/** Absent when the frame succeeded. */
	readonly failure?: FrameFailure;
	/** The engine's own words for how it ended. */
	readonly stop: string;
	/** Program counter of the last instruction it started. Absent when it ran none. */
	readonly lastPc?: number;
	/** Those of its JUMPs and JUMPIs, in order. Empty for a frame that succeeded. */
	readonly jumps: readonly number[];
	/** There were too many to keep, so {@link jumps} is empty though it failed. */
	readonly jumpsDropped: boolean;
	/** Its input or output was too much to keep, and is `0x`. */
	readonly dataDropped: boolean;
}

/** What ran when a read or an estimate failed: see `webevm/trace-failures`. */
export interface FailureTrace {
	/** In the order they were entered, the request's own first. Never empty. */
	readonly frames: readonly TraceFrame[];
	/**
	 * How many frames were given up, 0 for all but the largest runs. Those that
	 * remain hold the path to the last one entered.
	 */
	readonly framesDropped: number;
	/**
	 * The code of each contract that failed, by {@link TraceFrame.codeAddress}. That
	 * of a create is its {@link TraceFrame.input}. One may be missing, when they are
	 * more than 4 MiB together.
	 */
	readonly codes: Readonly<Record<Hex, Hex>>;
	/**
	 * What a transaction with this request would have paid for before its first
	 * instruction: the base cost, its calldata, its lists.
	 *
	 * AN `eth_call`'S `gas` COMES ON TOP OF IT, while a transaction's limit
	 * includes it. So replaying a transaction with `eth_call` and its own limit
	 * gives it this much more gas than it had.
	 */
	readonly intrinsicGas: bigint;
	/**
	 * What that transaction would have been charged. When it is not the `gasUsed` of
	 * its receipt, the replay may not have run as the transaction did.
	 *
	 * The reverse does not hold: a faithful replay can differ. A read warms nothing in
	 * advance, so a transaction whose access list names a slot it uses paid less for
	 * it; and a failed EIP-7702 transaction keeps its refund for an authority that
	 * existed.
	 */
	readonly gasUsed: bigint;
}

/** What the node hands {@link FailureTracer.trace}: the read that failed. */
export interface FailedRead {
	readonly engine: Engine;
	readonly request: ReadCallRequest;
	readonly result: ReadCallResult;
	/** The JSON-RPC request, for what it lists. */
	readonly params: {accessList?: unknown; authorizationList?: unknown};
	readonly common: Common;
	/** The code at an address, in the state the read ran on. */
	getCode(address: Uint8Array): Promise<Uint8Array>;
}

/** What {@link traceFailures} returns: the `traceFailures` option of `createNode`. */
export interface FailureTracer {
	/** Throws when `engine` cannot record frames. The node calls it at construction. */
	check(engine: Engine): void;
	/** Runs the read again. `undefined` when there is nothing to tell. Never rejects. */
	trace(read: FailedRead): Promise<FailureTrace | undefined>;
	/** `error`, with `trace` on it. Not enumerable: see {@link RpcError.trace}. */
	attach(error: RpcError, trace: FailureTrace): RpcError;
}

/** evm2's words for a failure (`InstrStop`). Another engine may use the same ones, or its own. */
const FAILURES: Readonly<Record<string, FrameFailure>> = {
	Revert: 'revert',
	OutOfGas: 'out-of-gas',
	MemoryOOG: 'out-of-gas',
	MemoryLimitOOG: 'out-of-gas',
	PrecompileOOG: 'out-of-gas',
	InvalidOperandOOG: 'out-of-gas',
	ReentrancySentryOOG: 'out-of-gas',
	InvalidFEOpcode: 'invalid',
	OpcodeNotFound: 'unknown-opcode',
	NotActivated: 'unknown-opcode',
	InvalidJump: 'invalid-jump',
	CallNotAllowedInsideStatic: 'static-call-violation',
	StateChangeDuringStaticCall: 'static-call-violation',
	OutOfFunds: 'insufficient-balance',
	CallTooDeep: 'call-too-deep',
	CreateContractSizeLimit: 'code-rejected',
	CreateContractStartingWithEF: 'code-rejected',
	CreateInitCodeSizeLimit: 'code-rejected',
	CreateCollision: 'create-collision',
};

/** The failures of a frame that ran nothing. */
const REFUSED: ReadonlySet<FrameFailure | undefined> = new Set([
	'insufficient-balance',
	'call-too-deep',
] as const);

/** Codes held by one trace, in bytes: a failure can go through any number of contracts. */
const MAX_CODE = 4 << 20;

async function toTrace(
	read: FailedRead,
	recorded: readonly RecordedFrame[],
	framesDropped: number,
): Promise<FailureTrace> {
	const {request, result, params, common, getCode} = read;
	// A contract made during the run is gone from the state when that run failed.
	const made = new Map<Hex, Uint8Array>();
	for (const f of recorded)
		if (f.to && f.status === 'success' && f.kind.startsWith('CREATE'))
			made.set(bytesToHex(f.to), f.output);
	const codes: Record<Hex, Hex> = {};
	const looked = new Set<Hex>();
	let held = 0;
	const keepCode = async (address: Uint8Array) => {
		const key = bytesToHex(address);
		if (looked.has(key)) return;
		looked.add(key);
		const code = made.get(key) ?? (await getCode(address));
		if (code.length === 0 || held + code.length > MAX_CODE) return;
		held += code.length;
		codes[key] = bytesToHex(code);
	};
	const frames: TraceFrame[] = [];
	for (const f of recorded) {
		const failed = f.status !== 'success';
		if (failed && f.lastPc !== undefined && !f.kind.startsWith('CREATE'))
			await keepCode(f.codeAddress);
		frames.push({
			kind: f.kind,
			depth: f.depth,
			from: bytesToHex(f.from),
			to: bytesToHex(f.to),
			callTarget: bytesToHex(f.callTarget),
			codeAddress: bytesToHex(f.codeAddress),
			value: f.value,
			gasLimit: f.gasLimit,
			gasUsed: f.gasUsed,
			input: bytesToHex(f.input),
			output: bytesToHex(f.output),
			...(failed && {failure: FAILURES[f.stop] ?? 'other'}),
			stop: f.stop,
			...(f.lastPc !== undefined && {lastPc: f.lastPc}),
			jumps: Array.from(f.jumps),
			jumpsDropped: f.jumpsDropped,
			dataDropped: f.dataDropped,
		});
	}
	const intrinsicGas =
		intrinsicGasOf(request.data, request.to === undefined, common) +
		accessListGas(params.accessList) +
		authorizationListGas(params.authorizationList);
	const floorGas = calldataFloorGas(request.data, common);
	const charged = result.executionGasUsed + intrinsicGas;
	return {
		frames,
		framesDropped,
		codes,
		intrinsicGas,
		gasUsed: charged < floorGas ? floorGas : charged,
	};
}

/** Pass what it returns to `createNode` as `traceFailures`. See this module's top. */
export function traceFailures(): FailureTracer {
	return {
		check(engine) {
			const recording = engine.recordsFrames;
			if (recording !== undefined && !('unavailable' in recording)) return;
			throw new Error(
				`webevm: the engine '${engine.id}' cannot record what ran, which the traceFailures option needs, so the node was NOT created. ` +
					(recording === undefined
						? ''
						: `The engine says: "${recording.unavailable}". `) +
					'webevm/evm2 can, with evm2-wasm 0.2.0 or later: createNode({engine: await createEvm2Engine({wasm}), traceFailures: traceFailures()}). ' +
					'Use it, or create the node without traceFailures.',
			);
		},
		async trace(read) {
			try {
				const recording = read.engine.recordsFrames;
				if (recording === undefined || 'unavailable' in recording)
					return undefined; // `check` refused it
				const {result, frames, framesDropped} = await recording.call(
					read.request,
				);
				// Refused before it ran: there is nothing to tell.
				if (
					frames.length === 0 ||
					frames[0].status === 'success' ||
					REFUSED.has(FAILURES[frames[0].stop])
				)
					return undefined;
				if (
					result.executionGasUsed !== read.result.executionGasUsed ||
					!equalsBytes(result.returnValue, read.result.returnValue)
				)
					return undefined;
				return await toTrace(read, frames, framesDropped);
			} catch {
				// The error of the read is what the caller must get.
				return undefined;
			}
		},
		attach: (error, trace) =>
			Object.defineProperty(error, 'trace', {value: trace, configurable: true}),
	};
}

/** What the node calls when it is given the function itself: `createNode({traceFailures})`. */
traceFailures.check = (): never => {
	throw new Error(
		"webevm: traceFailures must be the object traceFailures() returns, so call it: createNode({traceFailures: traceFailures()}), with traceFailures from 'webevm/trace-failures'.",
	);
};
