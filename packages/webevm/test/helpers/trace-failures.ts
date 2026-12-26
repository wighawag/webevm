/**
 * trace-failures.ts: runs in the browser PAGE. `createNode({traceFailures:
 * traceFailures()})` on evm2, through the public surface: what a failed
 * read's error says ran, and that asking changes nothing else (ADR 0023).
 *
 * The contracts are a few opcodes each, set with `evm_setCode`, so every program
 * counter asserted in ../trace-failures-expected.ts can be read off here.
 */
import {createNode} from '../../src/node.js';
import {consoleLog} from '../../src/console-log.js';
import {createWorkerNode} from '../../src/worker-client.js';
import {
	traceFailures,
	type FailureTrace,
	type FailureTracer,
} from '../../src/trace-failures.js';
import {RpcError, type Engine, type NodeOptions} from '../../src/types.js';

export type MakeEngine = () => Promise<Engine | undefined>;

const at = (n: string) => `0x${n.padStart(40, '0')}`;
const word = (address: string) => address.slice(2);
const push20 = (address: string) => `73${word(address)}`;

/** JUMP over a trap, JUMPI over another, then `REVERT(0, 1)` of 0xaa at pc 22. */
const REVERTS = '0x600556fefe5b6001600c57fe5b60aa60005360016000fd';
const REVERTING = at('c1');
/** CALL(REVERTING, input 0xee), then its revert data passed on, by `REVERT` at pc 47. */
const CALLER = at('c2');
const CALLS = `0x60ee6000536000600060016000600073${word(REVERTING)}5af1503d6000803e3d6000fd`;
/** Forever. */
const LOOP = '0x5b600056';
const LOOPING = at('c3');
/** Creates a contract whose code is one INVALID, calls it with 5000 gas, reverts. */
const FACTORY = at('c4');
const FACTORY_CODE =
	// init code: MSTORE8(0, 0xfe) RETURN(0, 1), 10 bytes, put at memory 22..32
	'0x6960fe60005360016000f3600052600a60166000f0' +
	// CALL(5000, it), then REVERT(0, 0)
	'6000600060006000600085611388f15060006000fd';
/** Logs 0xbb to the console, then reverts. */
const CONSOLE = '000000000000000000636f6e736f6c652e6c6f67';
const LOGGING = at('c5');
/** `log(uint256)` of 7: selector 0xf82c50f1. */
const LOGS =
	'0x63f82c50f160e01b6000526007600452' +
	`600060006024600073${CONSOLE}5afa5060006000fd`;
/** STATICCALL to a contract that writes. */
const WRITING = at('c6');
const READING = at('c7');
/** An EIP-7702 account that delegates to REVERTING, and a caller of it. */
const DELEGATED = at('d1');
const CALLS_DELEGATED = at('d2');
/** Calls itself with all it has, and reverts. */
const RECURSING = at('d3');
/** Calls an empty account with a megabyte, over and over. */
const HEAVY = at('d4');
/** CALLCODE(WRITING), STATICCALL(STATIC_CALLER), CREATE2 of nothing, then a revert. */
const KINDS = at('e1');
/** CALLs REVERTING, and goes on. */
const STATIC_CALLER = at('e2');
const BAD_JUMP = at('e3');
const UNKNOWN = at('e4');
/** `REVERT(0, 0x7fffffff)`: out of gas, for the memory it asks for. */
const HUGE_REVERT = at('e5');
const WRITES_THEN_HUGE = at('e6');
/** 24 kB of code, called without gas again and again: it fails each time. */
const LARGE = at('e7');
const LOOPS_LARGE = at('e8');
/** Needs a search: CALLs a contract that burns, forwarding 63/64. Succeeds. */
const FINE = at('c9');

const CODE: Record<string, string> = {
	[REVERTING]: REVERTS,
	[CALLER]: CALLS,
	[LOOPING]: LOOP,
	[FACTORY]: FACTORY_CODE,
	[LOGGING]: LOGS,
	[WRITING]: '0x6001600055',
	[READING]: `0x600060006000600073${word(WRITING)}5afa1560285760006000fd5b60006000fd`,
	[DELEGATED]: `0xef0100${word(REVERTING)}`,
	[CALLS_DELEGATED]: `0x6000600060006000600073${word(DELEGATED)}5af160006000fd`,
	[RECURSING]: '0x60006000600060006000305af160006000fd',
	[HEAVY]: `0x5b60006000620f4240600073${word(at('ee'))}61fffffa50600056`,
	[KINDS]: [
		`0x60006000600060006000${push20(WRITING)}61fffff250`,
		`6000600060006000${push20(STATIC_CALLER)}5afa50`,
		'6001600060006000f550',
		'60006000fd',
	].join(''),
	[STATIC_CALLER]: `0x60006000600060006000${push20(REVERTING)}5af100`,
	[BAD_JUMP]: '0x600456fe00',
	[UNKNOWN]: '0x0c',
	[HUGE_REVERT]: '0x637fffffff6000fd',
	[WRITES_THEN_HUGE]: `0x600160005560006000600060006000${push20(HUGE_REVERT)}61fffff160006000fd`,
	[LARGE]: `0x${'5b'.repeat(24_000)}`,
	[LOOPS_LARGE]: `0x5b60006000600060006000${push20(LARGE)}6000f150600056`,
	[FINE]: `0x6000600060006000600073${word(WRITING)}5af100`,
};
const FROM = at('f1');

/** The trace as plain JSON, bigints as decimals. */
const plain = (trace: FailureTrace | undefined) =>
	trace === undefined
		? null
		: JSON.parse(
				JSON.stringify(trace, (_, v) =>
					typeof v === 'bigint' ? v.toString() : v,
				),
			);

async function failure(run: Promise<unknown>) {
	try {
		return {resolved: await run};
	} catch (e) {
		const error = e as RpcError;
		return {
			isRpcError: error instanceof RpcError,
			code: error.code,
			message: error.message,
			data: error.data ?? null,
			keys: Object.keys(error).sort(),
			trace: plain(error.trace),
		};
	}
}

export async function runTraceFailuresChecks(makeEngine: MakeEngine) {
	const make = async (options: NodeOptions = {}) => {
		const node = await createNode({
			chainId: 31337,
			initialBalances: {[FROM]: 10n ** 20n},
			senderMode: 'trusted',
			stateHistory: {blocks: 16},
			engine: await makeEngine(),
			...options,
		});
		for (const [address, code] of Object.entries(CODE))
			await node.request({method: 'evm_setCode', params: [address, code]});
		await node.mine();
		return node;
	};
	const call = (to: string, more: object = {}) => ({from: FROM, to, ...more});
	const traced = await make({traceFailures: traceFailures()});
	const off = await make();
	const request = (method: string, ...params: unknown[]) =>
		failure(traced.request({method, params}));

	// ---- what is reported ----
	const cases = {
		nested: await request('eth_call', call(CALLER), 'latest'),
		estimate: await request('eth_estimateGas', call(CALLER)),
		fill: await request('eth_fillTransaction', call(CALLER)),
		outOfGas: await request('eth_call', call(LOOPING, {gas: '0x3e8'})),
		estimateOutOfGas: await request(
			'eth_estimateGas',
			call(LOOPING, {gas: '0xc350'}),
		),
		createdThenFailed: await request('eth_call', call(FACTORY)),
		staticViolation: await request('eth_call', call(READING)),
		delegated: await request('eth_call', call(CALLS_DELEGATED)),
		recursion: await request('eth_estimateGas', call(RECURSING)),
		heavy: await request('eth_call', call(HEAVY, {gas: '0x4c4b40'})),
		kinds: await request('eth_call', call(KINDS)),
		badJump: await request('eth_call', call(BAD_JUMP)),
		unknown: await request('eth_call', call(UNKNOWN)),
		hugeRevert: await request('eth_call', call(WRITES_THEN_HUGE)),
		long: await request('eth_estimateGas', call(LOOPING)),
		deployment: await request('eth_estimateGas', {from: FROM, data: REVERTS}),
		insufficientBalance: await request('eth_call', {
			from: at('99'),
			to: REVERTING,
			value: '0x1',
		}),
		succeeds: await request('eth_call', call(WRITING)),
		notExecuted: await request('eth_getBalance', 'nonsense'),
	};

	const afterRecursion = await request('eth_call', call(CALLER));

	// ---- the same errors as a node without it ----
	const offRequest = (method: string, ...params: unknown[]) =>
		failure(off.request({method, params}));
	const withoutOption = {
		nested: await offRequest('eth_call', call(CALLER), 'latest'),
		estimate: await offRequest('eth_estimateGas', call(CALLER)),
		outOfGas: await offRequest('eth_call', call(LOOPING, {gas: '0x3e8'})),
	};

	// ---- on the state and in the block the read ran on ----
	const before = (await traced.request({method: 'eth_blockNumber'})) as string;
	const OTHER = '0x60006000fd';
	await traced.request({method: 'evm_setCode', params: [REVERTING, OTHER]});
	await traced.mine();
	const history = {
		past: await request('eth_call', call(REVERTING), before),
		head: await request('eth_call', call(REVERTING), 'latest'),
		overridden: await request('eth_call', call(REVERTING), 'latest', {
			[REVERTING]: {code: '0x5b5b60006000fd'},
		}),
	};
	await traced.request({method: 'evm_setCode', params: [REVERTING, REVERTS]});
	// the replays below ask for the state of a block, and this is not in one yet
	await traced.mine();
	const [a, b] = await Promise.all([
		request('eth_call', call(REVERTING)),
		request('eth_call', call(LOOPING, {gas: '0x3e8'})),
	]);
	const concurrent = {reverting: a, looping: b};

	// ---- a replayed transaction: its receipt's gas tells whether it is the same ----
	async function replay(to: string, gas: bigint, data = '0x') {
		const {createTx} = await import('@ethereumjs/tx');
		const {Common, Mainnet, Hardfork} = await import('@ethereumjs/common');
		const {bytesToHex, createAddressFromString} =
			await import('@ethereumjs/util');
		const nonce = await traced.request({
			method: 'eth_getTransactionCount',
			params: [FROM, 'latest'],
		});
		const raw = createTx(
			{
				type: 2,
				nonce: nonce as `0x${string}`,
				to: createAddressFromString(to),
				gasLimit: gas,
				data: data as `0x${string}`,
				maxFeePerGas: 10n ** 10n,
				maxPriorityFeePerGas: 1n,
				chainId: 31337n,
				v: 0n,
				r: 1n,
				s: 1n,
			},
			{
				common: new Common({
					chain: {...Mainnet, chainId: 31337},
					hardfork: Hardfork.Prague,
				}),
			},
		).serialize();
		const hash = await traced.request({
			method: 'evm_sendRawTransactionAs',
			params: [bytesToHex(raw), FROM],
		});
		const receipt = (await traced.request({
			method: 'eth_getTransactionReceipt',
			params: [hash],
		})) as {status: string; gasUsed: string; blockNumber: string};
		const parent = `0x${(Number(receipt.blockNumber) - 1).toString(16)}`;
		const again = (budget: bigint) =>
			request(
				'eth_call',
				call(to, {data, gas: `0x${budget.toString(16)}`}),
				parent,
			);
		const own = await again(gas);
		const intrinsic = BigInt(own.trace.intrinsicGas);
		const exact = await again(gas - intrinsic);
		return {
			status: receipt.status,
			receipt: BigInt(receipt.gasUsed).toString(),
			ownLimit: own.trace.gasUsed,
			lessIntrinsic: exact.trace.gasUsed,
		};
	}
	const replayed = {
		reverting: await replay(CALLER, 100_000n),
		outOfGas: await replay(LOOPING, 30_000n),
		withCalldata: await replay(CALLER, 100_000n, `0x${'ff00'.repeat(20)}`),
		// so much of it that EIP-7623's floor is what is paid
		atTheFloor: await replay(REVERTING, 100_000n, `0x${'ff'.repeat(1000)}`),
	};

	// ---- a second run nobody can see ----
	const counting = traceFailures();
	let asked = 0;
	const counted: FailureTracer = {
		...counting,
		trace: (read) => {
			asked++;
			return counting.trace(read);
		},
	};
	const printed: string[] = [];
	const logging = await make({
		traceFailures: counted,
		consoleLog: consoleLog({
			onLog: (e) => printed.push(`${e.source} ${e.message}`),
		}),
	});
	const quiet = async (method: string, params: unknown[]) =>
		logging.request({method, params}).catch(() => undefined);
	const steps: Record<string, number> = {};
	const step = async (name: string, run: () => Promise<unknown>) => {
		const was = asked;
		await run();
		steps[name] = asked - was;
	};
	await step('a call that succeeds', () => quiet('eth_call', [call(WRITING)]));
	await step('an estimate that searches', () =>
		quiet('eth_estimateGas', [call(FINE)]),
	);
	await step('a call that fails', () => quiet('eth_call', [call(LOGGING)]));
	await step('an estimate that fails', () =>
		quiet('eth_estimateGas', [call(CALLER)]),
	);

	const dump = async (options: NodeOptions) => {
		const node = await make({
			...options,
			computeStateRoot: true,
			genesisTimestamp: 1_700_000_000n,
			blockEnv: {timestamp: 1_700_000_100n},
		});
		for (const to of [
			CALLER,
			LOOPING,
			FACTORY,
			READING,
			WRITES_THEN_HUGE,
			RECURSING,
		])
			await node
				.request({
					method: 'eth_call',
					params: [call(to, {gas: '0xffff'})],
				})
				.catch(() => undefined);
		// what a read leaves warm would show in the price of the next one
		const gas = await node.request({
			method: 'eth_estimateGas',
			params: [call(FINE)],
		});
		await node.mine();
		const {blocks, ...state} = (await node.dumpState()) as unknown as {
			blocks: unknown;
		};
		void blocks;
		return JSON.stringify(
			{gas, root: await node.getStateRoot(), state},
			(_, v) =>
				typeof v === 'bigint'
					? `${v}`
					: v instanceof Uint8Array
						? Array.from(v)
						: v,
		);
	};
	const sameState =
		(await dump({traceFailures: traceFailures()})) === (await dump({}));

	// ---- a tracing that fails, or that ran something else ----
	const stub = (
		record: (read: Parameters<Engine['call']>[0]) => Promise<never>,
	): Engine => ({
		id: 'test-stub',
		call: async () => ({
			returnValue: new Uint8Array([1]),
			executionGasUsed: 5n,
			error: 'revert',
		}),
		transact: async () => {
			throw new Error('unused');
		},
		recordsFrames: {call: record},
	});
	const frame = {
		kind: 'CALL' as const,
		depth: 0,
		from: new Uint8Array(20),
		to: new Uint8Array(20),
		callTarget: new Uint8Array(20),
		codeAddress: new Uint8Array(20),
		value: 0n,
		gasLimit: 9n,
		gasUsed: 5n,
		input: new Uint8Array(),
		output: new Uint8Array(),
		status: 'revert' as const,
		stop: 'revert',
		jumps: [],
		jumpsDropped: false,
		dataDropped: false,
	};
	const broken = async (record: () => Promise<unknown>) => {
		const node = await createNode({
			engine: stub(record as never),
			traceFailures: traceFailures(),
		});
		return failure(
			node.request({method: 'eth_call', params: [{to: at('c8')}]}),
		);
	};
	const ran = (returned: number, used: bigint) => async () => ({
		result: {
			returnValue: new Uint8Array([returned]),
			executionGasUsed: used,
			error: 'revert',
		},
		frames: [frame],
		framesDropped: 0,
	});
	const tracingFails = {
		throws: await broken(async () => {
			throw new Error('the recorder broke');
		}),
		otherData: await broken(ran(2, 5n)),
		otherGas: await broken(ran(1, 6n)),
		theSame: await broken(ran(1, 5n)),
	};

	// ---- refused at construction ----
	const refusal = (options: object) =>
		createNode(options as NodeOptions).then(
			() => 'CREATED',
			(e: Error) => e.message,
		);
	const {recordsFrames: _none, ...undeclared} = stub(async () => {
		throw new Error('unused');
	});
	const refused = {
		notCalled: await refusal({traceFailures}),
		undeclared: await refusal({
			engine: undeclared,
			traceFailures: traceFailures(),
		}),
	};

	const engineId = traced.engine.id;
	return {
		engineId,
		addresses: {
			DELEGATED,
			REVERTING,
			CALLER,
			LOOPING,
			FACTORY,
			WRITING,
			READING,
			FROM,
		},
		code: CODE,
		cases,
		afterRecursion,
		withoutOption,
		history,
		concurrent,
		replayed,
		steps,
		printed,
		sameState,
		tracingFails,
		refused,
	};
}

/** The refusals of a node that cannot trace, none of which needs evm2. */
export async function runTraceFailuresRefusals(workerUrl: string) {
	const refusal = (made: Promise<unknown>) =>
		made.then(
			() => 'CREATED',
			(e: Error) => e.message,
		);
	return {
		defaultEngine: await refusal(createNode({traceFailures: traceFailures()})),
		worker: await refusal(
			createWorkerNode({
				worker: new Worker(workerUrl, {type: 'module'}),
				traceFailures: traceFailures(),
			} as never),
		),
	};
}

/** The trace through a Worker, whose module is ./trace-failures-worker.ts. */
export async function runTraceFailuresWorkerChecks(workerUrl: string) {
	const node = await createWorkerNode({
		worker: new Worker(workerUrl, {type: 'module'}),
	});
	for (const address of [REVERTING, LARGE, LOOPS_LARGE])
		await node.request({
			method: 'evm_setCode',
			params: [address, CODE[address]],
		});
	const failed = async (to: string) => {
		const started = performance.now();
		const error = (await node
			.request({method: 'eth_call', params: [{to}, 'latest']})
			.catch((e: unknown) => e)) as RpcError;
		return {
			isRpcError: error instanceof RpcError,
			code: error.code,
			keys: Object.keys(error),
			frames: error.trace?.frames.length,
			first: error.trace?.frames[0].lastPc,
			codes: Object.keys(error.trace?.codes ?? {}).sort(),
			gasUsed: typeof error.trace?.gasUsed,
			seconds: (performance.now() - started) / 1000,
		};
	};
	return {
		small: await failed(REVERTING),
		large: await failed(LOOPS_LARGE),
		addresses: {REVERTING, LARGE, LOOPS_LARGE},
	};
}
