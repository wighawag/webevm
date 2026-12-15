/**
 * read-purity.ts: A READ CHANGES NOTHING A LATER BLOCK DOES. ENGINE-PARAMETERISED.
 *
 * The node promises that `eth_call`, `eth_estimateGas` and `eth_fillTransaction`
 * are pure: their writes are reverted. Reverting the writes is not enough,
 * though. An EVM keeps bookkeeping BESIDE the state between executions (the
 * default engine's journal: the EIP-161 touched set, warm addresses and slots;
 * its original-storage cache, which SSTORE prices against; transient storage),
 * and a read that leaves any of it behind changes what the NEXT transaction
 * does: an empty account the read touched deleted by the next transaction's
 * EIP-161 cleanup, an SSTORE priced against the value a read saw rather than
 * the block's, a refund that comes out different. Every receipt still says
 * success, so nothing but a comparison shows it. And since a persistence log
 * (ADR 0019) replays a chain WITHOUT its reads, such a leak also makes a saved
 * chain refuse to load.
 *
 * THE TEST IS A DIFFERENTIAL OF THE WHOLE CLASS, not of one shape: one
 * deterministic chain (a pinned clock, transactions signed up front with fixed
 * gas, contracts placed by `initialState`) is run on a fresh node with NO reads,
 * then once per read shape with only that shape's reads interleaved where the
 * chain places them, then with EVERY read; each run's blocks, receipts (gas,
 * cumulative gas, logs), `eth_getLogs`, `dumpState` (state, history) and state
 * root must equal the read-free run byte for byte. The shapes are the ones
 * whose leftovers differ: plain reads, estimates and fills, a reverted and an
 * out-of-gas read, a read that CREATEs, one that SELFDESTRUCTs (with value, and
 * inside a constructor), a precompile touch (0x03), an empty account called
 * with and without value, transient storage, a historical read at a past
 * block, state and stateDiff overrides, and reads followed by `evm_setStorageAt`
 * and by `evm_revert` before the next transaction, each before a transaction
 * whose gas or effect the leftover would change (SSTORE pricing and EIP-3529
 * refunds included).
 */
import {createNode, type NodeOptions, type SlimNode} from '../../src/index.js';
import type {EngineFactory} from './conformance.js';
import {privateKeyToAccount} from 'viem/accounts';
import type {Hex} from 'viem';

const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const account = privateKeyToAccount(PK);
const CHAIN_ID = 31337;
const TIME = 1_800_000_000n;
const BASE_FEE = 1_000_000_000n;

const word = (n: number | bigint) =>
	'0x' + BigInt(n).toString(16).padStart(64, '0');
const addr = (tail: string) => ('0x' + tail.padStart(40, '0')) as Hex;

/** `sstore(0, calldataload(0))`; slot 0 starts at 1, so SSTORE pricing and refunds read its ORIGINAL value. */
const STORE = addr('5701');
/** Calldata given: `tstore(0, calldataload(0))`. None: `sstore(1, tload(0))`, which reads 0 unless transient storage leaked. */
const TSTORE = addr('7570');
/** `create(0, 0, 0)`: the created address depends on this contract's nonce. */
const CREATOR = addr('c4ea');
/** Creates a child whose constructor is `selfdestruct(caller)` (EIP-6780: the child is removed). */
const SD_CREATOR = addr('5dc0');
/** `selfdestruct(caller)`: hands its balance to the caller. */
const SELFD = addr('5e1f');
/** Always reverts. */
const REVERTER = addr('4e4e');
/** Empty accounts at genesis (balance, nonce and code all zero): EIP-161's targets. */
const EMPTY1 = addr('e001');
const EMPTY2 = addr('e002');
const RIPEMD = addr('03');

const CODE = {
	[STORE]: '0x60003560005500',
	[TSTORE]: '0x3615600c5760003560005d005b60005c60015500',
	[CREATOR]: '0x600060006000f000',
	[SD_CREATOR]: '0x6133ff6000526002601e6000f000',
	[SELFD]: '0x33ff',
	[REVERTER]: '0x60006000fd',
};

function options(engine?: unknown): NodeOptions {
	return {
		chainId: CHAIN_ID,
		hardfork: 'osaka',
		computeStateRoot: true,
		stateHistory: {blocks: 32},
		genesisTimestamp: TIME,
		blockEnv: {timestamp: TIME + 12n},
		baseFeePerGas: BASE_FEE,
		initialState: {
			[account.address]: {balance: 10n ** 24n},
			[STORE]: {code: CODE[STORE], storage: {'0x0': word(1)}},
			[TSTORE]: {code: CODE[TSTORE]},
			[CREATOR]: {code: CODE[CREATOR], nonce: 1n},
			[SD_CREATOR]: {code: CODE[SD_CREATOR], nonce: 1n},
			[SELFD]: {code: CODE[SELFD]},
			[REVERTER]: {code: CODE[REVERTER]},
			[EMPTY1]: {balance: 0n, nonce: 0n},
			[EMPTY2]: {balance: 0n, nonce: 0n},
		},
		...(engine ? {engine: engine as NodeOptions['engine']} : {}),
	};
}

async function rpc(
	node: SlimNode,
	method: string,
	params: unknown[] = [],
): Promise<any> {
	return node.request({method, params});
}
/**
 * Run a read and report how it ended: `ok`, or the start of its error. Some
 * must fail (a revert, out of gas); the outcomes are PINNED by the spec, so a
 * read that stops reaching the EVM (a parameter refused before execution)
 * cannot pass as one that ran.
 */
async function read(
	node: SlimNode,
	method: string,
	params: unknown[],
): Promise<string> {
	try {
		await rpc(node, method, params);
		return 'ok';
	} catch (e) {
		return String((e as Error)?.message ?? e).slice(0, 40);
	}
}

const from = account.address;
/** One read shape: a name, and what it does. */
interface Read {
	shape: string;
	/** The outcome of each read it makes, in order. */
	run(node: SlimNode): Promise<string[]>;
}
const R = {
	call: (data: string): Read => ({
		shape: 'eth_call',
		run: async (n) => [
			await read(n, 'eth_call', [{from, to: STORE, data}, 'latest']),
		],
	}),
	estimate: (data: string): Read => ({
		shape: 'eth_estimateGas',
		run: async (n) => [
			await read(n, 'eth_estimateGas', [{from, to: STORE, data}, 'latest']),
		],
	}),
	fill: (data: string): Read => ({
		shape: 'eth_fillTransaction',
		run: async (n) => [
			await read(n, 'eth_fillTransaction', [{from, to: STORE, data}]),
		],
	}),
	transient: (): Read => ({
		shape: 'transient storage',
		run: async (n) => [
			await read(n, 'eth_call', [
				{from, to: TSTORE, data: word(0x42)},
				'latest',
			]),
		],
	}),
	create: (): Read => ({
		shape: 'CREATE',
		run: async (n) => {
			const out: string[] = [];
			out.push(await read(n, 'eth_call', [{from, to: CREATOR}, 'latest']));
			out.push(
				await read(n, 'eth_estimateGas', [{from, to: CREATOR}, 'latest']),
			);
			return out;
		},
	}),
	selfdestructInConstructor: (): Read => ({
		shape: 'SELFDESTRUCT in a constructor',
		run: async (n) => [
			await read(n, 'eth_call', [{from, to: SD_CREATOR}, 'latest']),
		],
	}),
	selfdestructWithValue: (): Read => ({
		shape: 'SELFDESTRUCT with value',
		run: async (n) => [
			await read(n, 'eth_call', [{from, to: SELFD, value: '0x1'}, 'latest']),
		],
	}),
	precompile: (): Read => ({
		shape: 'precompile 0x03',
		run: async (n) => [
			await read(n, 'eth_call', [{from, to: RIPEMD, data: '0x1234'}, 'latest']),
		],
	}),
	emptyAccount: (): Read => ({
		shape: 'an empty account',
		run: async (n) => [
			await read(n, 'eth_call', [{from, to: EMPTY1}, 'latest']),
		],
	}),
	valueToEmpty: (): Read => ({
		shape: 'value to an empty account',
		run: async (n) => {
			const out: string[] = [];
			out.push(
				await read(n, 'eth_call', [{from, to: EMPTY2, value: '0x5'}, 'latest']),
			);
			out.push(
				await read(n, 'eth_estimateGas', [
					{from, to: EMPTY2, value: '0x5'},
					'latest',
				]),
			);
			return out;
		},
	}),
	reverted: (): Read => ({
		shape: 'a reverted read',
		run: async (n) => {
			const out: string[] = [];
			out.push(await read(n, 'eth_call', [{from, to: REVERTER}, 'latest']));
			out.push(
				await read(n, 'eth_estimateGas', [{from, to: REVERTER}, 'latest']),
			);
			return out;
		},
	}),
	// `gas` on a read is the EXECUTION budget (the node adds intrinsic gas):
	// 4,096 starts the call and runs out at its SSTORE.
	outOfGas: (): Read => ({
		shape: 'an out-of-gas read',
		run: async (n) => [
			await read(n, 'eth_call', [
				{from, to: STORE, data: word(3), gas: '0x1000'},
				'latest',
			]),
		],
	}),
	historical: (k: number): Read => ({
		shape: 'a historical eth_call',
		run: async (n) => [
			await read(n, 'eth_call', [
				{from, to: STORE, data: word(11)},
				'0x' + k.toString(16),
			]),
		],
	}),
	stateDiff: (): Read => ({
		shape: 'a stateDiff override',
		run: async (n) => [
			await read(n, 'eth_call', [
				{from, to: STORE, data: word(1)},
				'latest',
				{[STORE]: {stateDiff: {[word(0)]: word(77)}}},
			]),
		],
	}),
	stateOverride: (): Read => ({
		shape: 'a state override',
		run: async (n) => [
			await read(n, 'eth_estimateGas', [
				{from, to: STORE, data: word(2)},
				'latest',
				{[STORE]: {state: {[word(0)]: word(0)}}, [EMPTY1]: {balance: '0x9'}},
			]),
		],
	}),
	beforeCheat: (): Read => ({
		shape: 'a read, then evm_setStorageAt',
		run: async (n) => [
			await read(n, 'eth_call', [{from, to: STORE, data: word(6)}, 'latest']),
		],
	}),
	beforeRevert: (): Read => ({
		shape: 'a read, then evm_revert',
		run: async (n) => [
			await read(n, 'eth_call', [{from, to: STORE, data: word(13)}, 'latest']),
		],
	}),
};

/** One step of the chain: reads (filtered per run), then what changes the chain. */
interface Step {
	reads: Read[];
	act(
		node: SlimNode,
		tx: (to: Hex, data?: string, value?: bigint) => Promise<unknown>,
		readIf: (r: Read) => Promise<void>,
		rewindNonce: () => void,
	): Promise<void>;
}

const CHAIN: Step[] = [
	{
		reads: [R.call(word(9)), R.estimate(word(7)), R.fill(word(5))],
		act: (_n, tx) => tx(STORE, word(5)).then(() => undefined),
	},
	{reads: [R.transient()], act: (_n, tx) => tx(TSTORE).then(() => undefined)},
	{reads: [R.create()], act: (_n, tx) => tx(CREATOR).then(() => undefined)},
	{
		reads: [R.selfdestructInConstructor()],
		act: (_n, tx) => tx(SD_CREATOR).then(() => undefined),
	},
	{
		reads: [R.selfdestructWithValue()],
		act: (_n, tx) => tx(SELFD).then(() => undefined),
	},
	{
		// Slot 0 is 5 here: storing 0 earns the EIP-3529 refund.
		reads: [
			R.precompile(),
			R.emptyAccount(),
			R.valueToEmpty(),
			R.reverted(),
			R.outOfGas(),
		],
		act: (_n, tx) => tx(STORE, word(0)).then(() => undefined),
	},
	{
		// At block 1 slot 0 was 5; at the head it is 0.
		reads: [R.historical(1)],
		act: (_n, tx) => tx(STORE, word(8)).then(() => undefined),
	},
	{
		reads: [R.stateDiff(), R.stateOverride()],
		act: (_n, tx) => tx(STORE, word(4)).then(() => undefined),
	},
	{
		reads: [R.beforeCheat()],
		act: async (n, tx) => {
			await rpc(n, 'evm_setStorageAt', [STORE, '0x0', word(0x2a)]);
			await tx(STORE, word(3));
		},
	},
	{
		reads: [],
		// The read sees slot 0 at 12; the revert puts it back to 3.
		act: async (n, tx, readIf, rewindNonce) => {
			const id = await rpc(n, 'evm_snapshot');
			await tx(STORE, word(12));
			await readIf(R.beforeRevert());
			await rpc(n, 'evm_revert', [id]);
			rewindNonce(); // the revert took the sender's nonce back too
		},
	},
	{reads: [], act: (_n, tx) => tx(STORE, word(14)).then(() => undefined)},
	// After all of it, transactions touching what the reads touched.
	{
		reads: [R.emptyAccount(), R.valueToEmpty()],
		act: (_n, tx) => tx(EMPTY1, undefined, 0n).then(() => undefined),
	},
];

/** Everything a consumer can read, as one JSON string. */
async function fingerprint(node: SlimNode) {
	const head = Number(await rpc(node, 'eth_blockNumber'));
	const blocks: unknown[] = [];
	const receipts: unknown[] = [];
	for (let n = 0; n <= head; n++) {
		const b = await rpc(node, 'eth_getBlockByNumber', [
			'0x' + n.toString(16),
			true,
		]);
		blocks.push(b);
		for (const t of b.transactions)
			receipts.push(await rpc(node, 'eth_getTransactionReceipt', [t.hash]));
	}
	return {
		head,
		blocks,
		receipts,
		logs: await rpc(node, 'eth_getLogs', [{fromBlock: '0x0'}]),
		dump: await node.dumpState(),
		root: await node.getStateRoot(),
	};
}

function firstDifference(
	a: unknown,
	b: unknown,
	path = '$',
): string | undefined {
	if (JSON.stringify(a) === JSON.stringify(b)) return undefined;
	if (a && b && typeof a === 'object' && typeof b === 'object') {
		for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
			const d = firstDifference((a as any)[k], (b as any)[k], `${path}.${k}`);
			if (d) return d;
		}
	}
	return `${path}: ${JSON.stringify(a)?.slice(0, 120)} vs ${JSON.stringify(b)?.slice(0, 120)}`;
}

/** Run the chain on a fresh node, with the reads `keep` selects. */
async function runChain(
	makeEngine: EngineFactory | undefined,
	keep: (shape: string) => boolean,
) {
	const node = await createNode(
		options(makeEngine ? await makeEngine() : undefined),
	);
	let nonce = 0;
	const tx = async (to: Hex, data?: string, value?: bigint) => {
		const raw = await account.signTransaction({
			chainId: CHAIN_ID,
			type: 'eip1559',
			nonce: nonce++,
			to,
			...(data ? {data: data as Hex} : {}),
			...(value !== undefined ? {value} : {}),
			gas: 300_000n,
			maxFeePerGas: 2n * BASE_FEE,
			maxPriorityFeePerGas: 1n,
		});
		return rpc(node, 'eth_sendRawTransactionSync', [raw]);
	};
	let readsRun = 0;
	const outcomes: Record<string, string[]> = {};
	const readIf = async (r: Read) => {
		if (!keep(r.shape)) return;
		(outcomes[r.shape] ??= []).push(...(await r.run(node)));
		readsRun++;
	};
	for (const step of CHAIN) {
		for (const r of step.reads) await readIf(r);
		await step.act(node, tx, readIf, () => nonce--);
	}
	const fp = await fingerprint(node);
	const engineId = node.engine.id;
	await node.dispose();
	return {fp, readsRun, outcomes, engineId};
}

export async function runReadPurityChecks(makeEngine?: EngineFactory) {
	const base = await runChain(makeEngine, () => false);
	const shapes = [
		...new Set(CHAIN.flatMap((s) => s.reads.map((r) => r.shape))),
		R.beforeRevert().shape,
	];
	const byShape: Record<
		string,
		{readsRun: number; outcomes: string[]; diff: string | undefined}
	> = {};
	for (const shape of shapes) {
		const run = await runChain(makeEngine, (s) => s === shape);
		byShape[shape] = {
			readsRun: run.readsRun,
			outcomes: run.outcomes[shape] ?? [],
			diff: firstDifference(base.fp, run.fp),
		};
	}
	const all = await runChain(makeEngine, () => true);
	// Every transaction of the chain mined and succeeded (a run that failed
	// them all would compare equal too).
	const statuses = (base.fp.receipts as any[]).map((r) => r.status);
	return {
		engineId: base.engineId,
		head: base.fp.head,
		statuses,
		byShape,
		all: {readsRun: all.readsRun, diff: firstDifference(base.fp, all.fp)},
	};
}

/** Just the every-read run against the read-free one: the conformance battery's guard. */
export async function readsBetweenTransactionsChangeNothing(
	makeEngine?: EngineFactory,
) {
	const base = await runChain(makeEngine, () => false);
	const all = await runChain(makeEngine, () => true);
	return {readsRun: all.readsRun, diff: firstDifference(base.fp, all.fp)};
}
