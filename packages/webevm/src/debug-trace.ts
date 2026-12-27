/**
 * debug-trace.ts: `webevm/debug-trace`, what `debug_traceTransaction` and
 * `debug_traceCall` answer.
 *
 * ```ts
 * const node = await createNode({
 * 	stateHistory: {blocks: 64},
 * 	debugTrace: () =>
 * 		import('webevm/debug-trace').then(({debugTracer}) => debugTracer({wasm: wasmUrl})),
 * });
 * await node.request({method: 'debug_traceTransaction', params: [hash]});
 * ```
 *
 * ALWAYS ON EVM2, in an instance of its own made for each trace, whatever engine the
 * node runs on. The default engine cannot be watched safely (ADR 0023), and evm2 only
 * writes into the checkpoint the node opened, which is always undone (ADR 0024).
 *
 * A TRACE THAT IS NOT WHAT HAPPENED IS NOT GIVEN. The transactions of the block that
 * came first are run again, then this one, and each must end as its receipt says.
 *
 * NEVER CUT IN SILENCE. An answer has a size limit, since a million steps in this
 * format do not fit in the memory of a tab. Past it the request fails, and says what
 * to ask instead.
 *
 * The formats are those of the `debug` namespace of Ethereum's execution-apis, and
 * geth's for `prestateTracer`. `offset` and `webevmOutlineTracer` are ours, and may change.
 */
import type {Block} from '@ethereumjs/block';
import type {Common} from '@ethereumjs/common';
import type {TypedTransaction} from '@ethereumjs/tx';
import type {Address} from '@ethereumjs/util';
import {
	createEvm,
	KECCAK_EMPTY,
	readTrace,
	type AccountChange,
	type AccountState,
	type ExecuteOptions,
	type Outcome,
	type RecordedTrace,
	type StateStore,
	type TraceEnter,
	type TraceExit,
	type TraceOptions,
	type TraceVisitor,
	type WasmSource,
	type Evm,
} from 'evm-wasm-loader';
import {OPCODES} from './opcodes.js';
import {SimpleStateManagerStore} from './revm-state-store.js';
import type {OverlayStorageStateManager} from './state-manager.js';
import {RpcError, type SerializedReceipt} from './types.js';
import {
	blockEnvOf,
	transactionOptionsOf,
	WASM_SPEC_BY_HARDFORK,
} from './wasm-engine.js';

type Hex = `0x${string}`;

/** One step, as the `debug` namespace has it. */
export interface StructLog {
	pc: number;
	op: string;
	/** The gas left before it. */
	gas: number;
	/** 0 when the step halted its frame: see {@link error}. */
	gasCost: number;
	/** 1 for the transaction's own frame. */
	depth: number;
	/** Why the step halted its frame. A REVERT has none. */
	error?: string;
	/** Absent when it is 0. */
	refund?: number;
	/** Bottom first. Steps share the arrays they have in common: do not write to them. */
	stack?: string[];
	/** 32 bytes each. Absent when it is empty. Shared, as {@link stack} is. */
	memory?: string[];
	returnData?: string;
	/** At an SLOAD and an SSTORE: every slot of the contract touched so far. */
	storage?: Record<string, string>;
}

/** What no `tracer` answers. */
export interface StructLogTrace {
	gas: number;
	failed: boolean;
	returnValue: string;
	structLogs: StructLog[];
}

/** What `callTracer` answers. */
export interface CallFrame {
	type: string;
	from: string;
	to?: string;
	value?: string;
	gas: string;
	gasUsed: string;
	input: string;
	output?: string;
	error?: string;
	revertReason?: string;
	calls?: CallFrame[];
	logs?: {
		address: string;
		topics: string[];
		data: string;
		position: string;
		index: string;
	}[];
}

/** One call or create of an {@link OutlineTrace}. */
export interface OutlineFrame {
	type: string;
	/** 1 for the transaction's own, as {@link StructLog.depth}. */
	depth: number;
	/** The index in `frames` of the one that called it. -1 for the first. */
	parent: number;
	from: string;
	/** The account it runs as. For a create, the new contract. */
	to: string;
	/** Whose code runs. Not `to` for a DELEGATECALL. For a create the code is `input`. */
	codeAddress: string;
	value: string;
	gas: string;
	gasUsed: string;
	input: string;
	output: string;
	/** Why it failed, in the words of {@link CallFrame.error}. */
	error?: string;
	/** Its steps, and those of what it calls, go from this one to before {@link endStep}. */
	firstStep: number;
	endStep: number;
	/** Where it ended. Absent when it ran no instruction. */
	lastPc?: number;
}

/**
 * What `webevmOutlineTracer` answers: where a debugger starts. It is webevm's own, and
 * NOT STABLE: it may change in any release until a debugger is built on it.
 */
export interface OutlineTrace {
	gas: number;
	failed: boolean;
	returnValue: string;
	/** How many steps there are: `offset` goes from 0 to one less. */
	steps: number;
	/** In the order they were entered. */
	frames: OutlineFrame[];
	/** Every JUMP and JUMPI: the number of its step, and its program counter. */
	jumps: {step: number[]; pc: number[]};
}

interface PrestateAccount {
	balance?: string;
	nonce?: number;
	code?: string;
	codeHash?: string;
	storage?: Record<string, string>;
}
/** What `prestateTracer` answers, by address. */
export type Prestate = Record<string, PrestateAccount>;

/** The second parameter of `debug_traceTransaction`, the third of `debug_traceCall`. */
export interface TraceConfig {
	/** `callTracer`, `prestateTracer` or `webevmOutlineTracer`. Without it, the steps. */
	tracer?: string;
	tracerConfig?: {
		/** `callTracer` */
		onlyTopCall?: boolean;
		withLog?: boolean;
		/** `prestateTracer` */
		diffMode?: boolean;
		disableCode?: boolean;
		disableStorage?: boolean;
		includeEmpty?: boolean;
	};
	enableMemory?: boolean;
	disableStack?: boolean;
	disableStorage?: boolean;
	enableReturnData?: boolean;
	/** How many steps at most. 0, the default, is all of them. */
	limit?: number;
	/** The number of the first step, 0 unless set. It is webevm's own. */
	offset?: number;
	/** `debug_traceCall` only. */
	stateOverrides?: unknown;
}

/** What the node hands the tracer of itself. */
export interface TraceHost {
	readonly common: Common;
	readonly stateManager: OverlayStorageStateManager;
	/** `undefined` when no block has that number. */
	readonly getBlockHash: (number: bigint) => Uint8Array | undefined;
	/** What BLOCKHASH then gave. */
	readonly noBlockHash: Uint8Array;
	/**
	 * The node's engine goes on running the code of a contract that was destroyed, or whose
	 * account has none. The default one does, and evm2 does not.
	 */
	readonly runsLeftCode: boolean;
}

/** A transaction of the block, in the order they were mined. */
export interface MinedTransaction {
	readonly tx: TypedTransaction;
	readonly sender: Address;
	readonly receipt: SerializedReceipt;
	/** Whether the sender did not sign it. It is only asked of one that holds code. */
	isImpersonated(): boolean;
}

/** What {@link debugTracer} returns. The node opens a checkpoint before it calls it, and undoes it after. */
export interface DebugTracer {
	/** The last of `transactions`, which are the first ones of `block`. */
	traceTransaction(
		host: TraceHost,
		block: Block,
		transactions: readonly MinedTransaction[],
		config: unknown,
	): Promise<unknown>;
	/** `gas` is the limit of a request that names none. */
	traceCall(
		host: TraceHost,
		block: Block,
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		params: any,
		gas: bigint,
		config: unknown,
	): Promise<unknown>;
}

export interface DebugTracerOptions {
	/**
	 * The `evm2-wasm` module (0.3 or later), as `createEvm2Engine` takes it: bytes, a
	 * `URL`, a string URL, a `Response`, or a compiled `WebAssembly.Module`.
	 */
	wasm: WasmSource;
	/**
	 * How much one answer may hold: stack items, words of memory, slots and jumps, counted
	 * once where steps share them, and 8 for a step. {@link DEFAULT_MAX_ITEMS} unless set. The recording
	 * it comes from may take 8 bytes for each.
	 */
	maxItems?: number;
}

export const DEFAULT_MAX_ITEMS = 8_000_000;

const invalid = (message: string) => new RpcError(-32602, message);
const failed = (message: string) => new RpcError(-32000, message);

// ---------- hex ----------

const BYTE = /* @__PURE__ */ Array.from({length: 256}, (_, i) =>
	i.toString(16).padStart(2, '0'),
);
function hex(bytes: Uint8Array): Hex {
	// in pieces: one string per byte would stay a chain of them in V8
	const parts: string[] = ['0x'];
	for (let i = 0; i < bytes.length; i += 32) {
		let part = '';
		const end = Math.min(i + 32, bytes.length);
		for (let j = i; j < end; j++) part += BYTE[bytes[j]];
		parts.push(part);
	}
	return parts.join('') as Hex;
}
const quantity = (n: number | bigint) => `0x${n.toString(16)}`;
/** A `0x` quantity as the 32 bytes it is. */
const padded = (word: string) => `0x${word.slice(2).padStart(64, '0')}`;
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
	a.length === b.length && a.every((byte, i) => byte === b[i]);

// ---------- words ----------

/** evm2's names for a halt, in geth's words. The specification leaves them to the client. */
const HALTS: Readonly<Record<string, string>> = {
	Revert: 'execution reverted',
	OutOfGas: 'out of gas',
	MemoryOOG: 'out of gas',
	MemoryLimitOOG: 'out of gas',
	PrecompileOOG: 'out of gas',
	InvalidOperandOOG: 'out of gas',
	ReentrancySentryOOG: 'not enough gas for reentrancy sentry',
	InvalidFEOpcode: 'invalid opcode: INVALID',
	OpcodeNotFound: 'invalid opcode',
	NotActivated: 'invalid opcode',
	InvalidJump: 'invalid jump destination',
	StackUnderflow: 'stack underflow',
	StackOverflow: 'stack limit reached 1024',
	OutOfOffset: 'return data out of bounds',
	CallNotAllowedInsideStatic: 'write protection',
	StateChangeDuringStaticCall: 'write protection',
	OutOfFunds: 'insufficient balance for transfer',
	CallTooDeep: 'max call depth exceeded',
	NonceOverflow: 'nonce uint64 overflow',
	CreateCollision: 'contract address collision',
	CreateContractSizeLimit: 'max code size exceeded',
	CreateContractStartingWithEF: 'invalid code: must not begin with 0xef',
	CreateInitCodeSizeLimit: 'max initcode size exceeded',
	PrecompileError: 'precompile failed',
};
const inWords = (stop: string) => HALTS[stop] ?? stop;
const UNDEFINED_OPCODE = new Set(['OpcodeNotFound', 'NotActivated']);
const undefinedOpcode = (opcode: number) =>
	`opcode 0x${opcode.toString(16)} not defined`;
const opName = (opcode: number) => OPCODES[opcode] ?? undefinedOpcode(opcode);

const PANICS: Readonly<Record<number, string>> = {
	0x00: 'generic panic',
	0x01: 'assert(false)',
	0x11: 'arithmetic underflow or overflow',
	0x12: 'division or modulo by zero',
	0x21: 'enum overflow',
	0x22: 'invalid encoded storage byte array accessed',
	0x31: 'out-of-bounds array access; popping on an empty array',
	0x32: 'out-of-bounds access of an array or bytesN',
	0x41: 'out of memory',
	0x51: 'uninitialized function',
};

/** The reason in the data of a revert: `Error(string)`, not empty, or `Panic(uint256)`. */
function revertReason(data: Uint8Array): string | undefined {
	const selector = hex(data.subarray(0, 4));
	const word = (at: number) =>
		data.length < at + 32 ? undefined : BigInt(hex(data.subarray(at, at + 32)));
	if (selector === '0x4e487b71') {
		const code = word(4);
		return code === undefined
			? undefined
			: (PANICS[Number(code)] ?? `unknown panic code: ${quantity(code)}`);
	}
	if (selector !== '0x08c379a0') return undefined;
	const offset = word(4);
	if (offset === undefined || offset > data.length) return undefined;
	const start = 4 + Number(offset);
	const length = word(start);
	if (!length || BigInt(start + 32) + length > data.length) return undefined;
	return new TextDecoder().decode(
		data.subarray(start + 32, start + 32 + Number(length)),
	);
}

// ---------- the size limit ----------

/** `next` is the config to ask with instead. */
function tooLarge(next: object | undefined): RpcError {
	return failed(
		'the trace is too large to be answered at once, and it is not cut. ' +
			(next === undefined
				? 'No smaller one can be asked for: what one step or one call holds is too much.'
				: `Ask with this config instead: ${JSON.stringify(next)}` +
					('limit' in next
						? `, and go on from the next offset. {"tracer":"webevmOutlineTracer"} says how many steps there are.`
						: '.')),
	);
}

/** Counts what an answer holds, and stops it when it is too much. */
function itemCounter(max: number, next: object | undefined) {
	let items = 0;
	return (more: number) => {
		items += more;
		if (items > max) throw tooLarge(next);
	};
}
type Count = ReturnType<typeof itemCounter>;

// ---------- what each tracer makes of a run ----------

/** What one tracer records, and what it makes of it. */
interface Tracer {
	record?: TraceOptions;
	/** The config that asks for less, when this one is too much. */
	next?: object;
	/** `gasLimit` is the transaction's, `firstLog` how many logs the block had before it. */
	result(
		run: {
			outcome: Outcome;
			trace: RecordedTrace;
			gasLimit: bigint;
			firstLog: number;
			/** Its input. */
			data: Uint8Array;
			reads: RecordingStore;
			/** Of the recording: evm2-wasm's `outcomeFormatVersion`. */
			format: number;
		},
		count: Count,
	): unknown;
}

const failedIn = (outcome: Outcome) => outcome.status !== 'success';
const summary = (outcome: Outcome) => ({
	gas: Number(outcome.gasUsed),
	failed: failedIn(outcome),
	returnValue: hex(outcome.returnData),
});

function structLogger(c: TraceConfig): Tracer {
	const whole = (name: 'limit' | 'offset') => {
		const value = c[name] ?? 0;
		if (!Number.isSafeInteger(value) || value < 0)
			throw invalid(
				`invalid trace config: ${name} must be a whole number, got ${JSON.stringify(c[name])}.`,
			);
		return value;
	};
	const limit = whole('limit');
	const offset = whole('offset');
	return {
		...(limit !== 1 && {
			next: {
				...c,
				offset,
				limit: limit === 0 ? 1000 : Math.ceil(Math.min(limit, 10_000) / 10),
			},
		}),
		record: {
			steps: {from: offset, ...(limit > 0 && {count: limit})},
			stack: !c.disableStack,
			memory: c.enableMemory === true,
			storage: !c.disableStorage,
			returnData: c.enableReturnData === true,
		},
		result: ({outcome, trace}, count) => ({
			...summary(outcome),
			structLogs: structLogs(trace, c, count),
		}),
	};
}

/** A frame that is running, and what its last step had. */
interface RunningFrame {
	step?: StructLog;
	opcode: number;
	stack: string[];
	memory: string[];
	/** The same, as bytes. */
	bytes: Uint8Array;
	returnData?: string;
	/** The current step has not said what it cost. */
	pending: boolean;
}

function structLogs(
	trace: RecordedTrace,
	c: TraceConfig,
	count: Count,
): StructLog[] {
	const logs: StructLog[] = [];
	const frames: RunningFrame[] = [];
	const storages = new Map<string, Record<string, string>>();
	readTrace(trace, {
		enter: () =>
			void frames.push({
				opcode: 0,
				stack: [],
				memory: [],
				bytes: new Uint8Array(),
				pending: false,
			}),
		exit: () => void frames.pop(),
		step({opcode, pc, gas, refund, stack, memory, returnData}) {
			const frame = frames[frames.length - 1];
			if (stack) {
				frame.stack = frame.stack.slice(0, stack.kept).concat(stack.items);
				count(frame.stack.length);
			}
			if (memory) {
				const {length, offset, data} = memory;
				if (length !== frame.bytes.length) {
					const longer = new Uint8Array(length);
					longer.set(frame.bytes.subarray(0, length));
					frame.bytes = longer;
				}
				frame.bytes.set(data, offset);
				const words = frame.memory.slice();
				for (let i = words.length; i < length / 32; i++) words.push(ZERO_WORD);
				const end = offset + data.length;
				for (let i = Math.floor(offset / 32); i * 32 < end; i++)
					words[i] = hex(frame.bytes.subarray(i * 32, i * 32 + 32));
				frame.memory = words;
				count(words.length);
			}
			if (returnData) {
				frame.returnData = returnData.length > 0 ? hex(returnData) : undefined;
				count(returnData.length / 32);
			}
			frame.opcode = opcode;
			frame.pending = true;
			frame.step = {
				pc,
				op: opName(opcode),
				gas,
				gasCost: 0,
				depth: frames.length,
				...(refund > 0 && {refund}),
				...(!c.disableStack && {stack: frame.stack}),
				...(c.enableMemory &&
					frame.memory.length > 0 && {memory: frame.memory}),
				...(c.enableReturnData &&
					frame.returnData !== undefined && {returnData: frame.returnData}),
			};
			count(8); // what the step itself takes, next to an item
			logs.push(frame.step);
		},
		cost(gas) {
			const frame = frames[frames.length - 1];
			frame.step!.gasCost = gas;
			frame.pending = false;
		},
		fault(stop) {
			const {step, opcode} = frames[frames.length - 1];
			const isUndefined = UNDEFINED_OPCODE.has(stop);
			if (isUndefined) step!.op = undefinedOpcode(opcode);
			step!.gasCost = 0;
			step!.error = isUndefined
				? `${inWords(stop)}: ${step!.op}`
				: inWords(stop);
		},
		storage(address, slot, value) {
			const key = hex(address);
			let slots = storages.get(key);
			if (!slots) storages.set(key, (slots = {}));
			slots[padded(slot)] = padded(value);
			const frame = frames[frames.length - 1];
			if (!frame.pending) return; // of a step before the window
			frame.step!.storage = {...slots};
			count(Object.keys(slots).length);
		},
	});
	return logs;
}
const ZERO_WORD = /* @__PURE__ */ padded('0x0');

/** A call that has started, for the tracers that show calls. */
function callOf(f: TraceEnter) {
	const isCreate = f.kind.startsWith('CREATE');
	return {
		type: f.kind,
		// a DELEGATECALL keeps the caller of its caller, and is made by the account it runs as
		from: hex(f.kind === 'DELEGATECALL' ? f.to : f.from),
		to: hex(isCreate ? f.to : f.callTarget),
		value: quantity(f.value),
		gas: quantity(f.gasLimit),
		input: hex(f.input),
		isCreate,
	};
}

function callTracer(c: NonNullable<TraceConfig['tracerConfig']>): Tracer {
	return {
		...((!c.onlyTopCall || c.withLog) && {
			next: {tracer: 'callTracer', tracerConfig: {onlyTopCall: true}},
		}),
		// The first call alone, but for logs: the ones inside count in the index of its own.
		// The data of the first is known without, and that of the others may be what is too much.
		record: c.onlyTopCall
			? c.withLog
				? {logs: true}
				: {topOnly: true}
			: {data: true, logs: true},
		result({outcome, trace, gasLimit, firstLog, data}, count) {
			const running: {frame: CallFrame; isCreate: boolean}[] = [];
			let root: CallFrame | undefined;
			/** Of the frames that did not fail, in the order they were emitted. */
			const logs: {
				log: NonNullable<CallFrame['logs']>[number];
				of: CallFrame;
			}[] = [];
			/** Calls that are left out still say where logs are, and whose. */
			const isShown = () => running.length === 0 || !c.onlyTopCall;
			const add = (frame: CallFrame) => {
				if (!isShown()) return;
				count(8);
				if (running.length === 0) root = frame;
				else (running[running.length - 1].frame.calls ??= []).push(frame);
			};
			/** Where the logs of each running frame start in {@link logs}. */
			const marks: number[] = [];
			readTrace(trace, {
				enter(f) {
					const {type, from, to, value, gas, input, isCreate} = callOf(f);
					const frame: CallFrame = {
						type,
						from,
						to,
						...(type !== 'STATICCALL' && {value}),
						gas: running.length === 0 ? quantity(gasLimit) : gas,
						gasUsed: '0x0',
						input: running.length === 0 ? hex(data) : input,
					};
					count(f.input.length / 32);
					add(frame);
					running.push({frame, isCreate});
					marks.push(logs.length);
				},
				exit(f) {
					const {frame, isCreate} = running.pop()!;
					const mark = marks.pop()!;
					const isRoot = running.length === 0;
					frame.gasUsed = quantity(isRoot ? outcome.gasUsed : f.gasUsed);
					const output = isRoot ? outcome.returnData : f.output;
					count(output.length / 32);
					const reverted = f.status === 'revert';
					if (output.length > 0 && (reverted || f.status === 'success'))
						frame.output = hex(output);
					if (f.status === 'success') return;
					frame.error = inWords(f.stop);
					if (isCreate) delete frame.to;
					const reason = reverted ? revertReason(output) : undefined;
					if (reason !== undefined) frame.revertReason = reason;
					// what it emitted, and what it called, never took effect
					logs.length = mark;
				},
				log(address, topics, data) {
					if (!c.withLog) return;
					const of = running[running.length - 1].frame;
					if (running.length === 1 || !c.onlyTopCall)
						count(4 + data.length / 32);
					logs.push({
						of,
						log: {
							address: hex(address),
							topics: topics.map(hex),
							data: hex(data),
							position: quantity(of.calls?.length ?? 0),
							index: '0x0',
						},
					});
				},
				selfdestruct(contract, target, value) {
					if (c.onlyTopCall) return;
					add({
						type: 'SELFDESTRUCT',
						from: hex(contract),
						to: hex(target),
						value: quantity(value),
						gas: '0x0',
						gasUsed: '0x0',
						input: '0x',
					});
				},
			});
			logs.forEach(({log, of}, i) => {
				log.index = quantity(firstLog + i);
				if (!c.onlyTopCall || of === root) (of.logs ??= []).push(log);
			});
			return root;
		},
	};
}

function outlineTracer(): Tracer {
	return {
		next: {offset: 0, limit: 1000},
		record: {jumps: true, data: true},
		result({outcome, trace}, count) {
			const frames: OutlineFrame[] = [];
			const running: number[] = [];
			const jumps: OutlineTrace['jumps'] = {step: [], pc: []};
			readTrace(trace, {
				enter(f) {
					const {type, value, gas, input} = callOf(f);
					count(16 + f.input.length / 32);
					running.push(frames.length);
					frames.push({
						type,
						depth: running.length,
						parent: running.length > 1 ? running[running.length - 2] : -1,
						from: hex(f.from),
						to: hex(f.to),
						codeAddress: hex(f.codeAddress),
						value,
						gas,
						gasUsed: '0x0',
						input,
						output: '0x',
						firstStep: f.step,
						endStep: f.step,
					});
				},
				exit(f: TraceExit) {
					const frame = frames[running.pop()!];
					count(f.output.length / 32);
					frame.gasUsed = quantity(f.gasUsed);
					frame.output = hex(f.output);
					frame.endStep = f.step;
					if (f.status !== 'success') frame.error = inWords(f.stop);
					if (f.lastPc !== undefined) frame.lastPc = f.lastPc;
				},
				jump(step, pc) {
					count(2);
					jumps.step.push(step);
					jumps.pc.push(pc);
				},
			} satisfies TraceVisitor);
			const trace_: OutlineTrace = {
				...summary(outcome),
				steps: trace.steps,
				frames,
				jumps,
			};
			return trace_;
		},
	};
}

function prestateTracer(c: NonNullable<TraceConfig['tracerConfig']>): Tracer {
	if (c.diffMode && c.includeEmpty)
		throw invalid(
			'invalid trace config: diffMode does not go with includeEmpty.',
		);
	/** An account as it was before the transaction, with the slots it touched. */
	const before = (reads: RecordingStore, address: string): PrestateAccount => {
		const {account, slots} = reads.accounts.get(address)!;
		const code = account && reads.codeOf(account.codeHash);
		const hasCode = code !== undefined && code.length > 0;
		return {
			balance: quantity(account?.balance ?? 0n),
			...(account && account.nonce > 0n && {nonce: Number(account.nonce)}),
			...(hasCode && !c.disableCode && {code: hex(code)}),
			...(hasCode && {codeHash: hex(account!.codeHash)}),
			...(!c.disableStorage &&
				slots.size > 0 && {storage: Object.fromEntries(slots)}),
		};
	};
	const codeSize = (reads: RecordingStore, account?: AccountState) =>
		(account && reads.codeOf(account.codeHash)?.length) ?? 0;
	const isEmpty = (a: PrestateAccount) =>
		a.balance === '0x0' && !a.nonce && !a.codeHash && !a.storage;

	const diff = (reads: RecordingStore, changes: readonly AccountChange[]) => {
		const pre: Prestate = {};
		const post: Prestate = {};
		for (const change of changes) {
			const address = hex(change.address);
			if (!reads.accounts.has(address)) continue;
			const was = before(reads, address);
			const storage: Record<string, string> = {};
			const written: Record<string, string> = {};
			const slots = reads.accounts.get(address)!.slots;
			if (!c.disableStorage)
				for (const {slot, value} of change.storage) {
					const key = hex(slot);
					const [old, now] = [slots.get(key) ?? ZERO_WORD, hex(value)];
					if (old === now) continue;
					if (old !== ZERO_WORD) storage[key] = old;
					if (now !== ZERO_WORD) written[key] = now;
				}
			const wasEmpty = isEmpty(was);
			delete was.storage;
			if (Object.keys(storage).length > 0) was.storage = storage;
			const balance = quantity(change.balance);
			const codeHash = hex(change.codeHash);
			// none, when a delegation was removed
			const hasOtherCode = codeHash !== (was.codeHash ?? hex(NO_CODE));
			const nonce = Number(change.nonce);
			const now: PrestateAccount = {
				...(balance !== was.balance && {balance}),
				...(nonce !== (was.nonce ?? 0) && {nonce}),
				...(hasOtherCode &&
					!c.disableCode && {code: hex(change.code ?? EMPTY)}),
				...(hasOtherCode && {codeHash}),
				...(Object.keys(written).length > 0 && {storage: written}),
			};
			const isModified =
				change.deleted ||
				Object.keys(now).length > 0 ||
				Object.keys(storage).length > 0;
			if (!isModified || (change.deleted && wasEmpty)) continue;
			if (!wasEmpty) pre[address] = was;
			if (!change.deleted) post[address] = now;
		}
		return {pre, post};
	};

	const isWhole = !c.disableStorage || !c.disableCode;
	return {
		...(isWhole && {
			next: {
				tracer: 'prestateTracer',
				tracerConfig: {...c, disableStorage: true, disableCode: true},
			},
		}),
		// What is read of the state is all it takes, and calls are always recorded.
		record: {topOnly: true},
		result({outcome, reads}, count) {
			for (const {account, slots} of reads.accounts.values()) {
				const code = c.disableCode ? 0 : codeSize(reads, account);
				count(8 + code / 32 + (c.disableStorage ? 0 : slots.size));
			}
			if (c.diffMode) return diff(reads, outcome.stateChanges ?? []);
			const pre: Prestate = {};
			for (const address of reads.accounts.keys()) {
				const account = before(reads, address);
				if (c.includeEmpty || !isEmpty(account)) pre[address] = account;
			}
			return pre;
		},
	};
}

/** What {@link recordingTracer} answers. Not stable: {@link RecordingTrace.format} says what it is. */
export interface RecordingTrace {
	gas: number;
	failed: boolean;
	returnValue: string;
	/** How many steps ran. */
	steps: number;
	/** evm2-wasm's number for the format of `events` (its `outcomeFormatVersion`). */
	format: number;
	/** evm2-wasm's recording, which its `readTrace` reads. In hex when webevm-node sends it. */
	events: Uint8Array;
}

/** evm2-wasm's recording as it is: every step, in about 15 bytes each. */
function recordingTracer(): Tracer {
	return {
		next: {offset: 0, limit: 1000},
		record: {
			steps: {},
			stack: true,
			memory: true,
			storage: true,
			returnData: true,
			data: true,
			logs: true,
		},
		result: ({outcome, trace, format}): RecordingTrace => ({
			...summary(outcome),
			steps: trace.steps,
			format,
			// alone in its buffer, which a Worker sends whole
			events: trace.events.slice(),
		}),
	};
}

const TRACERS: Readonly<
	Record<string, (c: NonNullable<TraceConfig['tracerConfig']>) => Tracer>
> = {
	callTracer,
	prestateTracer,
	webevmOutlineTracer: outlineTracer,
	webevmRecordingTracer: recordingTracer,
};

function tracerOf(config: unknown): Tracer {
	if (config != null && typeof config !== 'object')
		throw invalid(`invalid trace config: ${JSON.stringify(config)}.`);
	const c = (config ?? {}) as TraceConfig;
	if (!c.tracer) return structLogger(c);
	const make = Object.hasOwn(TRACERS, c.tracer) && TRACERS[c.tracer];
	if (!make)
		throw invalid(
			`the tracer ${JSON.stringify(String(c.tracer).slice(0, 40))} is not supported. Use ${Object.keys(TRACERS).join(', ')}, or none for the steps. ` +
				'Tracers written in JavaScript are not run.',
		);
	return make(c.tracerConfig ?? {});
}

// ---------- the state it runs on ----------

/**
 * The node's state, which also remembers what was read of it, as it was before: what
 * evm2 asks for is what the transaction touched, and it asks once.
 */
class RecordingStore implements StateStore {
	readonly #store: SimpleStateManagerStore;
	/** By address, in the order they were read. */
	readonly accounts = new Map<
		string,
		{account: AccountState | undefined; slots: Map<string, string>}
	>();
	isRecording = false;
	/** Why evm2 may not have run what the node ran: see {@link refuseDoubt}. */
	#doubt: string | undefined;
	readonly #host: TraceHost;
	/** Destroyed by a transaction of the block that ran before. */
	readonly #destroyed = new Set<string>();

	constructor(store: SimpleStateManagerStore, host: TraceHost) {
		this.#store = store;
		this.#host = host;
	}
	afterTransaction({stateChanges}: Outcome) {
		for (const {address, selfdestructed, deleted} of stateChanges ?? [])
			if (selfdestructed && deleted) this.#destroyed.add(hex(address));
	}
	/**
	 * Refuses a trace that no receipt could tell to be wrong: a transaction that uses all
	 * its gas has the same receipt whatever it ran.
	 */
	refuseDoubt() {
		if (this.#doubt)
			throw failed(
				`the trace is not given, because it could be wrong: ${this.#doubt}.`,
			);
	}
	#checkCode(key: string, account: AccountState | undefined) {
		const {runsLeftCode, stateManager} = this.#host;
		const {codeStack} = stateManager;
		const isLeft = () =>
			(!account || sameBytes(account.codeHash, NO_CODE)) &&
			(codeStack[codeStack.length - 1].get(key as Hex)?.length ?? 0) > 0;
		if (runsLeftCode && (this.#destroyed.has(key) || isLeft()))
			this.#doubt ??= `it uses ${key}, a contract that was destroyed or lost its code, and whose code this node kept`;
	}
	codeOf(codeHash: Uint8Array) {
		return this.#store.getCode(codeHash);
	}
	/** An account that is only named by the transaction or the block. */
	touch(address: Uint8Array) {
		this.isRecording = true;
		this.getAccount(address);
		this.isRecording = false;
	}
	getAccount(address: Uint8Array) {
		const account = this.#store.getAccount(address);
		const key = hex(address);
		this.#checkCode(key, account);
		if (this.isRecording && !this.accounts.has(key))
			this.accounts.set(key, {account, slots: new Map()});
		return account;
	}
	getStorage(address: Uint8Array, slot: Uint8Array) {
		const value = this.#store.getStorage(address, slot);
		if (this.isRecording) {
			this.getAccount(address);
			const {slots} = this.accounts.get(hex(address))!;
			const key = hex(slot);
			if (!slots.has(key)) slots.set(key, value ? hex(value) : ZERO_WORD);
		}
		return value;
	}
	getCode(codeHash: Uint8Array) {
		return this.#store.getCode(codeHash);
	}
	getBlockHash(number: bigint) {
		return this.#store.getBlockHash(number) ?? this.#host.noBlockHash;
	}
	setAccount(address: Uint8Array, account: AccountState) {
		this.#store.setAccount(address, account);
	}
	setCode(codeHash: Uint8Array, code: Uint8Array) {
		this.#store.setCode(codeHash, code);
	}
	setStorage(address: Uint8Array, slot: Uint8Array, value: Uint8Array) {
		this.#store.setStorage(address, slot, value);
	}
	clearStorage(address: Uint8Array) {
		this.#store.clearStorage(address);
	}
	removeAccount(address: Uint8Array) {
		this.#store.removeAccount(address);
	}
}

/** Where a run did not end as the receipt says: nothing, or its status, gas or logs. */
function differences(outcome: Outcome, receipt: SerializedReceipt): string[] {
	const found: string[] = [];
	const compare = (what: string, ran: unknown, mined: unknown) => {
		if (ran !== mined)
			found.push(`${what} ${ran}, and the receipt has ${mined}`);
	};
	compare('status', outcome.success ? 1 : 0, receipt.status);
	compare('gas', outcome.gasUsed, BigInt(receipt.gasUsed));
	const logs = outcome.logs ?? [];
	const text = (log: {address: string; topics: string[]; data: string}) =>
		`${log.address} [${log.topics.join()}] ${log.data}`;
	compare('a number of logs of', logs.length, receipt.logs.length);
	const at = logs.findIndex(
		({address, topics, data}, i) =>
			receipt.logs[i] !== undefined &&
			text({
				address: hex(address),
				topics: topics.map(hex),
				data: hex(data),
			}) !== text(receipt.logs[i]),
	);
	if (at >= 0) found.push(`another log ${at}`);
	if (outcome.error) found.push(outcome.error);
	return found;
}

/** The code hash of an account that has none: keccak256 of nothing. */
const NO_CODE = /* @__PURE__ */ KECCAK_EMPTY;

/** The first outcome format of evm2-wasm with traces. */
const TRACE_OUTCOME_FORMAT = 7;

const EMPTY = /* @__PURE__ */ new Uint8Array();

/** The tracer of a node: what its `debugTrace` option returns. See this module's top. */
export async function debugTracer(
	options: DebugTracerOptions,
): Promise<DebugTracer> {
	const {maxItems = DEFAULT_MAX_ITEMS} = options;
	// Once: each trace then has an instance of its own, whose memory goes with it.
	const module = await compile(options.wasm);
	const {outcomeFormatVersion} = await createEvm({
		wasm: module,
		expectEngine: 'evm2',
	});
	if (outcomeFormatVersion < TRACE_OUTCOME_FORMAT)
		throw new Error(
			`webevm/debug-trace: this evm2.wasm cannot record a trace: it has outcome format ${outcomeFormatVersion}, and evm2-wasm 0.3.0 and later have ${TRACE_OUTCOME_FORMAT}.`,
		);

	async function start(host: TraceHost) {
		const {common, stateManager, getBlockHash} = host;
		const hardfork = common.hardfork();
		const spec = WASM_SPEC_BY_HARDFORK[hardfork];
		if (spec === undefined)
			throw failed(`a trace cannot be made on hardfork '${hardfork}'.`);
		const store = new SimpleStateManagerStore('webevm/debug-trace');
		store.bind(stateManager, {blockHash: getBlockHash});
		const reads = new RecordingStore(store, host);
		const evm = await createEvm({
			wasm: module,
			state: reads,
			expectEngine: 'evm2',
		});
		return {store, reads, evm, spec, chainId: common.chainId()};
	}

	/** Runs `run`, recorded for `tracer`, and what it makes of it. */
	function traced(
		tracer: Tracer,
		{reads, evm}: {reads: RecordingStore; evm: Evm},
		run: (record: Pick<ExecuteOptions, 'recordTrace'>) => Outcome,
		about: {gasLimit: bigint; firstLog: number; data: Uint8Array},
		check: (outcome: Outcome) => void,
	): unknown {
		reads.isRecording = true;
		const outcome = run({
			recordTrace: {...tracer.record, maxBytes: maxItems * 8},
		});
		reads.isRecording = false;
		reads.refuseDoubt();
		check(outcome);
		const trace = outcome.recordedTrace!;
		if (trace.truncated) throw tooLarge(tracer.next);
		return tracer.result(
			{outcome, trace, reads, format: evm.outcomeFormatVersion, ...about},
			itemCounter(maxItems, tracer.next),
		);
	}

	/** A run that breaks the instance: too many calls for the JavaScript stack, or its memory. */
	const notBroken = <T>(run: () => T): T => {
		try {
			return run();
		} catch (e) {
			if (e instanceof RangeError || e instanceof WebAssembly.RuntimeError)
				throw failed(
					`the trace could not be made: running it needs more stack or memory than this JavaScript engine gives (${e.message}). ` +
						'A Worker has another limit, which may be enough.',
				);
			throw e;
		}
	};

	return {
		async traceTransaction(host, block, transactions, config) {
			const tracer = tracerOf(config);
			const world = await start(host);
			const {evm, store, reads, spec, chainId} = world;
			const run = (
				{tx, sender, isImpersonated}: MinedTransaction,
				record?: Pick<ExecuteOptions, 'recordTrace'>,
			) => {
				store.beginExecution();
				const account = store.getAccount(sender.bytes);
				const code = account && store.getCode(account.codeHash);
				const asContract = code?.length ? isImpersonated() : false;
				const sent: ExecuteOptions = {
					...transactionOptionsOf(tx, sender.bytes, block),
					spec,
					chainId,
					...record,
					// as the engine does for the same sender: see `transact` in ./wasm-engine.ts
					...(asContract && {commit: false, disableEip3607: true}),
				};
				const outcome =
					tx.to === undefined
						? evm.create(sent)
						: evm.transact({...sent, to: tx.to.bytes});
				if (asContract) store.apply(outcome.stateChanges!);
				return outcome;
			};
			const checked = (outcome: Outcome, {receipt}: MinedTransaction) => {
				const found = differences(outcome, receipt);
				if (found.length === 0) return;
				throw failed(
					`the trace is not given, because it would be wrong: run again on evm2, transaction ${receipt.transactionHash} ` +
						`(number ${receipt.transactionIndex} of block ${receipt.blockNumber}) did not end as its receipt says. It had ${found.join('; ')}. ` +
						'Please report it to webevm: the engines should agree.',
				);
			};
			return notBroken(() => {
				const last = transactions[transactions.length - 1];
				let firstLog = 0;
				for (const before of transactions.slice(0, -1)) {
					const outcome = run(before);
					reads.refuseDoubt();
					checked(outcome, before);
					reads.afterTransaction(outcome);
					firstLog += before.receipt.logs.length;
				}
				reads.touch(last.sender.bytes);
				reads.touch(block.header.coinbase.bytes);
				return traced(
					tracer,
					world,
					(record) => run(last, record),
					{gasLimit: last.tx.gasLimit, firstLog, data: last.tx.data},
					(outcome) => checked(outcome, last),
				);
			});
		},

		async traceCall(host, block, params, defaultGas, config) {
			const tracer = tracerOf(config);
			const call = callOptionsOf(params, defaultGas);
			const world = await start(host);
			const {evm, store, reads, spec, chainId} = world;
			store.beginExecution();
			const options: ExecuteOptions = {
				...call,
				nonce: call.nonce ?? store.getAccount(call.from!)?.nonce ?? 0n,
				spec,
				chainId,
				block: blockEnvOf(block),
				// what a read is not held to: see `call` in ./wasm-engine.ts
				disableBaseFee: true,
				disableBlockGasLimit: true,
				disableTxGasLimitCap: true,
				disableEip3607: true,
			};
			reads.touch(call.from!);
			reads.touch(block.header.coinbase.bytes);
			return notBroken(() =>
				traced(
					tracer,
					world,
					(record) =>
						call.to === undefined
							? evm.create({
									...options,
									...record,
									commit: false,
									checkNonce: false,
								})
							: evm.call({...options, ...record}),
					{gasLimit: call.gasLimit!, firstLog: 0, data: call.data!},
					(outcome) => {
						if (outcome.status === 'validation-error')
							throw failed(
								`the call cannot run, so there is nothing to trace: ${outcome.error}.`,
							);
					},
				),
			);
		},
	};
}

async function compile(wasm: WasmSource): Promise<WebAssembly.Module> {
	if (wasm instanceof WebAssembly.Module) return wasm;
	if (wasm instanceof Uint8Array || wasm instanceof ArrayBuffer)
		return WebAssembly.compile(wasm as BufferSource);
	const response = await (typeof wasm === 'string' || wasm instanceof URL
		? fetch(wasm)
		: wasm);
	if (!response.ok)
		throw new Error(`evm2.wasm: ${response.status} ${response.statusText}`);
	return WebAssembly.compile(await response.arrayBuffer());
}

/** A JSON-RPC call object, as evm2 takes it. `gas` is a transaction's limit, as on geth. */
function callOptionsOf(
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	params: any,
	defaultGas: bigint,
): ExecuteOptions {
	const bytes = (value: unknown, name: string, length?: number) => {
		if (
			typeof value !== 'string' ||
			!/^0x([0-9a-fA-F]{2})*$/.test(value) ||
			(length !== undefined && value.length !== 2 + 2 * length)
		)
			throw invalid(`invalid call: ${name} is ${JSON.stringify(value)}.`);
		const out = new Uint8Array(value.length / 2 - 1);
		for (let i = 0; i < out.length; i++)
			out[i] = parseInt(value.slice(2 + 2 * i, 4 + 2 * i), 16);
		return out;
	};
	const number = (value: unknown, name: string) => {
		if (value == null) return undefined;
		if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value))
			throw invalid(`invalid call: ${name} is ${JSON.stringify(value)}.`);
		return BigInt(value);
	};
	const word = (value: unknown, name: string) =>
		bytes(padded(quantity(number(value, name) ?? 0n)), name, 32);
	const p = params ?? {};
	const fees = {
		gasPrice: number(p.gasPrice, 'gasPrice'),
		maxFeePerGas: number(p.maxFeePerGas, 'maxFeePerGas'),
		maxPriorityFeePerGas: number(
			p.maxPriorityFeePerGas,
			'maxPriorityFeePerGas',
		),
	};
	// without one evm2 would take the cap for the price
	if (fees.maxFeePerGas !== undefined) fees.maxPriorityFeePerGas ??= 0n;
	const nonce = number(p.nonce, 'nonce');
	const data = p.data ?? p.input;
	return {
		from: p.from == null ? new Uint8Array(20) : bytes(p.from, 'from', 20),
		...(p.to != null && {to: bytes(p.to, 'to', 20)}),
		data: data == null ? EMPTY : bytes(data, 'data'),
		value: number(p.value, 'value') ?? 0n,
		gasLimit: number(p.gas, 'gas') ?? defaultGas,
		...Object.fromEntries(
			Object.entries(fees).filter(([, fee]) => fee !== undefined),
		),
		...(nonce !== undefined && {nonce}),
		...(p.accessList?.length && {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			accessList: p.accessList.map((entry: any) => ({
				address: bytes(entry.address, 'accessList address', 20),
				storageKeys: (entry.storageKeys ?? []).map((key: unknown) =>
					bytes(key, 'accessList key', 32),
				),
			})),
		}),
		...(p.authorizationList?.length && {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			authorizationList: p.authorizationList.map((entry: any) => {
				const parity = number(entry.yParity ?? entry.v, 'yParity') ?? 0n;
				return {
					chainId: number(entry.chainId, 'authorization chainId') ?? 0n,
					address: bytes(entry.address, 'authorization address', 20),
					nonce: number(entry.nonce, 'authorization nonce') ?? 0n,
					yParity: Number(parity >= 27n ? parity - 27n : parity),
					r: word(entry.r, 'authorization r'),
					s: word(entry.s, 'authorization s'),
				};
			}),
		}),
	};
}
