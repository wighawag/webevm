/** The page of ../automine.spec.ts. */
import {
	captureEnv,
	type CodeUnderTest,
	type RunResult,
} from 'playwright-browser-harness/contract';
import {privateKeyToAccount} from 'viem/accounts';
import evm2 from 'evm2-wasm/evm2.wasm';
import revm from 'revm-wasm/revm.wasm';
import {debugTracer} from '../../src/debug-trace.js';
import {createEvm2Engine} from '../../src/evm2.js';
import {createNode} from '../../src/node.js';
import {createRevmEngine} from '../../src/revm.js';
import type {Engine, NodeOptions, SlimNode} from '../../src/types.js';
import {createWorkerNode} from '../../src/worker-client.js';
import {runAutomineModel} from './automine-model.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ENGINES: Record<string, () => Promise<Engine | undefined>> = {
	default: async () => undefined,
	revm: () => createRevmEngine({wasm: revm}),
	evm2: () => createEvm2Engine({wasm: evm2}),
};
const [A, B, C] = ['11', '22', '33'].map((byte) =>
	privateKeyToAccount(`0x${byte.repeat(32)}`),
);
const SINK = `0x${'77'.repeat(20)}`;
/** `if (slot 0) {slot 1 = 1; slot 2 = 1} else slot 0 = 1`: dearer once called. */
const DEARER = `0x${'22'.repeat(20)}`;
const said = (p: Promise<any>) =>
	p.then(
		(result) => result,
		(e) => `${e.code} ${e.message}`.slice(0, 60),
	);

/** A log, or a store of whole dumps, in memory. */
function store(isLog: boolean): any {
	const copy = structuredClone;
	if (!isLog)
		return {
			dump: null,
			async load() {
				return this.dump && copy(this.dump);
			},
			async save(dump: any) {
				this.dump = copy(dump);
			},
		};
	return {
		compactEvery: 4,
		compactWhenIdle: false,
		base: null,
		covers: undefined,
		records: [] as any[],
		async loadLog() {
			const {base, covers, records} = this;
			return base || records.length ? copy({base, covers, records}) : null;
		},
		async appendLog(records: any[]) {
			this.records.push(...copy(records));
		},
		async compactLog(base: any, covers: number) {
			this.base = copy(base);
			this.covers = covers;
			this.records = this.records.filter((r: any) => r.seq > covers);
		},
	};
}

const askOf =
	(node: {request: SlimNode['request']}) =>
	(method: string, ...params: unknown[]): Promise<any> =>
		node.request({method, params});
const signed = (from: typeof A, nonce: number, to = SINK) =>
	from.signTransaction({
		chainId: 31337,
		type: 'eip1559',
		nonce,
		gas: 100_000n,
		maxFeePerGas: 3n * 10n ** 9n,
		to: to as `0x${string}`,
	});

async function switched(ask: ReturnType<typeof askOf>) {
	const get = async () => [
		await ask('hardhat_getAutomine'),
		await ask('anvil_getAutomine'),
	];
	const block = async () => Number(await ask('eth_blockNumber'));
	const out: Record<string, unknown> = {start: await get()};
	out.answers = [
		await ask('evm_setAutomine', false),
		await ask('anvil_setAutomine', false),
	];
	out.off = await get();
	out.bad = [
		await said(ask('evm_setAutomine')),
		await said(ask('evm_setAutomine', 'true')),
		await said(ask('hardhat_setAutomine', true)),
	];
	const before = await block();
	const hashes = [
		await ask('eth_sendRawTransaction', await signed(A, 0)),
		await ask('eth_sendRawTransaction', await signed(B, 2)), // after a gap
		await ask('eth_sendRawTransaction', await signed(A, 1)),
		await ask('eth_sendRawTransaction', await signed(C, 0)),
	];
	out.waiting = [
		(await block()) - before,
		Number(await ask('eth_getTransactionCount', A.address, 'pending')),
	];
	await ask('evm_setAutomine', true);
	const where = async () => {
		const places = [];
		for (const hash of hashes) {
			const r = await ask('eth_getTransactionReceipt', hash);
			places.push(
				r && [Number(r.blockNumber) - before, Number(r.transactionIndex)],
			);
		}
		return places;
	};
	out.on = [await get(), (await block()) - before, await where()];
	// again: nothing can run, so there is no block
	await ask('evm_setAutomine', true);
	out.twice = (await block()) - before;
	// under automine, one that skips a nonce is refused, and the gap can be filled
	out.gap = await said(ask('eth_sendRawTransaction', await signed(C, 5)));
	out.afterGap = (await block()) - before;
	for (const nonce of [0, 1])
		hashes.push(await ask('eth_sendRawTransaction', await signed(B, nonce)));
	out.filled = [(await block()) - before, await where()];
	return out;
}

async function check(
	engine: string,
	workerUrl: string | undefined,
	seeds: {from: number; count: number},
) {
	const make = async (more: NodeOptions = {}) => {
		const made = await ENGINES[engine]();
		return createNode({
			chainId: 31337,
			initialBalances: Object.fromEntries(
				[A, B, C].map((a) => [a.address, 10n ** 20n]),
			),
			stateHistory: {blocks: 8},
			debugTrace: () => debugTracer({wasm: evm2}),
			...(made && {engine: made}),
			...more,
		});
	};
	const out: Record<string, unknown> = {};
	const node = await make();
	out.switched = await switched(askOf(node));
	await node.dispose();

	// ---- estimates and traces count what waits, once it is off ----
	{
		const node = await make({
			initialState: {
				[DEARER]: {code: '0x5f54600a5760015f55005b6001600155600160025500'},
			},
		});
		const ask = askOf(node);
		const call = {from: B.address, to: DEARER};
		const gas = async (...block: string[]) =>
			Number(await ask('eth_estimateGas', call, ...block));
		await ask('evm_setAutomine', false);
		const alone = await gas();
		await ask('eth_sendRawTransaction', await signed(A, 0, DEARER));
		const traced = await ask('debug_traceCall', call, 'pending');
		const after = await gas();
		await ask('evm_setAutomine', true);
		out.estimates = {
			alone,
			dearer: after > alone + 20_000,
			head: await gas('latest'),
			after,
			steps: traced.structLogs.length,
		};
		await node.dispose();
	}

	// ---- a snapshot has what waits, and not the setting ----
	{
		const node = await make();
		const ask = askOf(node);
		const inside = await ask('evm_snapshot');
		await ask('evm_setAutomine', false);
		const hash = await ask('eth_sendRawTransaction', await signed(A, 0));
		const waiting = await ask('evm_snapshot');
		await ask('evm_setAutomine', true);
		const known = async () => [
			await ask('hardhat_getAutomine'),
			(await ask('eth_getTransactionByHash', hash)) !== null,
			(await ask('eth_getTransactionReceipt', hash)) !== null,
		];
		const mined = await known();
		await ask('evm_revert', waiting);
		const back = await known();
		// it waited under automine: it goes with the next one sent
		await ask('eth_sendRawTransaction', await signed(B, 0));
		const next = await known();
		await ask('evm_revert', inside);
		out.snapshots = {mined, back, next, gone: await known()};
		await node.dispose();
	}

	// ---- what waits after a revert is counted: the next nonce is not refused ----
	{
		const node = await make();
		const ask = askOf(node);
		await ask('evm_setAutomine', false);
		const first = await ask('eth_sendRawTransaction', await signed(A, 0));
		const id = await ask('evm_snapshot');
		await ask('evm_setAutomine', true);
		await ask('evm_revert', id);
		const nonce = Number(
			await ask('eth_getTransactionCount', A.address, 'pending'),
		);
		const second = await ask('eth_sendRawTransaction', await signed(A, nonce));
		const places = [];
		for (const hash of [first, second]) {
			const r = await ask('eth_getTransactionReceipt', hash);
			places.push(r && [Number(r.blockNumber), Number(r.transactionIndex)]);
		}
		out.afterRevert = {nonce, places};
		await node.dispose();
	}

	// ---- nobody is left waiting without a word ----
	{
		const node = await make();
		const ask = askOf(node);
		const waits = async (hash: string) =>
			(await ask('eth_getTransactionByHash', hash)) !== null;
		const refusal = (sent: Promise<unknown>) =>
			sent.then(
				() => 'no error',
				(e: any) => `${e.code} ${e.message}`,
			);
		await ask('evm_setAutomine', false);
		const early = await signed(A, 1);
		const earlyHash = await ask('eth_sendRawTransaction', early);
		const words: unknown[] = [];
		for (const on of [false, true]) {
			await ask('evm_setAutomine', on);
			// waited for: it says that it still waits, and not to sign it with another nonce
			words.push(
				await refusal(ask('eth_sendRawTransactionSync', early)),
				(await ask('eth_sendRawTransaction', early)) === earlyHash,
				await waits(earlyHash),
			);
		}
		// what a block would drop is dropped when automine comes on, with no block
		await ask('evm_setAutomine', false);
		const spent = await ask('eth_sendRawTransaction', await signed(B, 0));
		await ask('evm_setNonce', B.address, '0x5');
		const head = await ask('eth_blockNumber');
		const warned: string[] = [];
		const {warn} = console;
		console.warn = (text: unknown) => warned.push(String(text));
		await ask('evm_setAutomine', true);
		console.warn = warn;
		out.words = {
			words,
			dropped: [
				warned.length,
				warned[0]?.startsWith(
					`webevm: the queued transaction ${spent} cannot be mined and is dropped: nonce too low`,
				),
				await waits(spent),
				await waits(earlyHash),
				(await ask('eth_blockNumber')) === head,
			],
		};
		// one that can never run now, sent again: its sender hears why, and it is gone
		await ask('evm_setNonce', A.address, '0x2');
		out.words.again = [
			(await refusal(ask('eth_sendRawTransaction', early))).slice(0, 20),
			await waits(earlyHash),
		];
		await node.dispose();
	}

	// ---- beside a timer, which goes on either way ----
	{
		const node = await make({
			miningConfig: {type: 'interval', intervalMs: 150},
		});
		const ask = askOf(node);
		const start = await ask('hardhat_getAutomine');
		await ask('evm_setAutomine', true);
		const hash = await ask('eth_sendRawTransaction', await signed(A, 0));
		const at = (await ask('eth_getTransactionReceipt', hash)) !== null;
		const from = Number(await ask('eth_blockNumber'));
		await new Promise((resolve) => setTimeout(resolve, 700));
		const more = Number(await ask('eth_blockNumber')) > from;
		out.timer = {start, at, more};
		await node.dispose();
	}

	if (workerUrl) {
		const node = await createWorkerNode({
			worker: new Worker(workerUrl),
			chainId: 31337,
			initialBalances: Object.fromEntries(
				[A, B, C].map((a) => [a.address, 10n ** 20n]),
			),
		} as any);
		out.worker = await switched(askOf(node as any));
		await node.dispose();
	}
	out.model = await runAutomineModel(
		{createNode, makeEngine: ENGINES[engine], store},
		seeds,
	);
	return out;
}

const cut: CodeUnderTest = {
	name: 'webevm: evm_setAutomine',
	async run(ctx): Promise<RunResult> {
		const errors: string[] = [];
		const results: Record<string, unknown> = {};
		try {
			const {engine, workerUrl, from, count} = ctx.params as any;
			results.automine = await check(engine, workerUrl, {from, count});
		} catch (e) {
			errors.push(String((e as Error)?.stack ?? e));
		}
		return {results, timings: [], errors, env: captureEnv()};
	},
};
export default cut;
