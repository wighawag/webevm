/**
 * debug-trace-safety.ts: runs in the browser PAGE. A trace runs on the node's own state
 * (ADR 0024), so this is what must never happen: a chain that is not what it would have
 * been without it. Twins are given the same random programs, transactions and cheats,
 * and one of them is traced, in every way a trace can end.
 */
import {privateKeyToAccount} from 'viem/accounts';
import {createNode} from '../../src/node.js';
import {
	debugTracer,
	type DebugTracer,
	type TraceHost,
} from '../../src/debug-trace.js';
import type {
	LogPersistenceAdapter,
	NodeOptions,
	PersistedLogRecord,
	SlimNode,
} from '../../src/types.js';
import type {TraceTestWorld} from './debug-trace.js';
import {random, randomProgram} from './random-programs.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Hex = `0x${string}`;
const sender = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const targets = [0, 1, 2, 3].map((n) =>
	(0xc000 + n).toString(16).padStart(40, '0'),
);
const NOBODY = 'dead'.padStart(40, '0');
const LOOPS = `0x${'a3'.padStart(40, '0')}` as Hex;
/** See ./debug-trace.ts: 10 steps a turn, as many turns as its calldata says. */
const LOOPS_CODE = '0x5f355b6001900380805f5260025700';
const turns = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

const ask = (node: SlimNode, method: string, ...params: unknown[]) =>
	node.request({method, params}) as Promise<any>;
const settled = (promise: Promise<unknown>) =>
	promise.then(
		(value) => JSON.stringify(value) ?? 'undefined',
		(e) => `${e.code} ${e.message}`,
	);

/**
 * A tracer that breaks in the middle: after `writes` more writes to the state, whoever
 * makes them, the store throws, inside the wasm. A trap, a lack of memory and an abort
 * all come out this way.
 */
function breaking(tracer: DebugTracer, writes: number): DebugTracer {
	const wounded = (host: TraceHost): TraceHost => {
		let left = writes;
		const stateManager = new Proxy(host.stateManager, {
			get(sm: any, name) {
				const value = sm[name];
				if (typeof value !== 'function') return value;
				if (!/^(set|clear|remove)\w+At$/.test(String(name)))
					return value.bind(sm);
				return (...args: unknown[]) => {
					if (left-- <= 0) throw new Error('broken on purpose');
					return value.apply(sm, args);
				};
			},
		});
		return {...host, stateManager};
	};
	return {
		traceTransaction: (host, ...rest) =>
			tracer.traceTransaction(wounded(host), ...rest),
		traceCall: (host, ...rest) => tracer.traceCall(wounded(host), ...rest),
	};
}

export async function runDebugTraceSafety(
	{makeEngine, evm2}: TraceTestWorld,
	{seeds, workerUrl}: {seeds: number; workerUrl?: string},
) {
	const module = await WebAssembly.compile(evm2 as BufferSource);
	const debugTrace = () => debugTracer({wasm: module});
	const make = async (options: NodeOptions = {}) => {
		const engine = await makeEngine();
		return createNode({
			chainId: 31337,
			computeStateRoot: true,
			stateHistory: {blocks: 6},
			genesisTimestamp: 1n,
			blockEnv: {timestamp: 9n},
			initialBalances: {[sender.address]: 10n ** 21n},
			debugTrace,
			...(engine && {engine}),
			...options,
		});
	};
	const out: Record<string, any> = {};

	// ---- twins, one of them traced ----
	const configs = [
		{},
		{enableMemory: true, limit: 40, offset: 10},
		{tracer: 'callTracer', tracerConfig: {withLog: true}},
		{tracer: 'prestateTracer', tracerConfig: {diffMode: true}},
		{tracer: 'webevmOutlineTracer'},
	];
	/** A store that keeps what it is given, and counts. */
	const store = () => {
		const written: string[] = [];
		const adapter: LogPersistenceAdapter = {
			compactWhenIdle: false,
			loadLog: async () => null,
			appendLog: async (records: readonly PersistedLogRecord[]) => {
				for (const r of records)
					written.push(r.kind === 'block' ? r.hash : `${r.method} ${r.params}`);
			},
			// `logTip` is a random number, of each base dump
			compactLog: async ({logTip: _, ...state}) =>
				void written.push(JSON.stringify(state)),
		};
		return {adapter, written};
	};
	const counts = {transactions: 0, traces: 0, refused: 0, broken: 0};
	const wrong: string[] = [];
	for (let seed = 1; seed <= seeds; seed++) {
		const run = async (traced: boolean) => {
			const next = random(seed);
			const saved = store();
			/** What the traces of this seed are like: apart from {@link next}, which both twins use. */
			const dice = random(seed + 1e6);
			const tracer = await debugTrace();
			const node = await make({
				persistence: saved.adapter as any,
				debugTrace: () => ({
					traceTransaction: (...args) =>
						(dice() < 0.4
							? breaking(tracer, Math.floor(dice() * 12))
							: tracer
						).traceTransaction(...args),
					traceCall: (...args) =>
						(dice() < 0.3 ? breaking(tracer, 0) : tracer).traceCall(...args),
				}),
			});
			for (const t of targets) {
				await ask(
					node,
					'evm_setCode',
					`0x${t}`,
					randomProgram(
						next,
						[...targets, NOBODY],
						3 + Math.floor(next() * 30),
					),
				);
				await ask(node, 'evm_setBalance', `0x${t}`, `0x${(9).toString(16)}`);
			}
			const roots: string[] = [];
			const hashes: Hex[] = [];
			const traceSome = async (mayWait: SlimNode) => {
				if (!traced) return;
				for (const hash of [...hashes, turns(7) as Hex]) {
					counts.traces++;
					const said = await settled(
						ask(
							mayWait,
							'debug_traceTransaction',
							hash,
							configs[Math.floor(dice() * configs.length)],
						),
					);
					if (said.includes('is not given'))
						wrong.push(`seed ${seed}: ${said}`);
					if (/^-?\d+ |^undefined /.test(said)) counts.refused++;
					if (said.includes('broken on purpose')) counts.broken++;
				}
			};
			let snapshot: string | undefined;
			let nonce = 0;
			let nonceThen = 0;
			for (let i = 0; i < 6; i++) {
				const to = `0x${targets[Math.floor(next() * 4)]}` as Hex;
				const cheat = next();
				if (cheat < 0.3)
					await ask(node, 'evm_setStorageAt', to, turns(0), turns(i + 1));
				if (cheat > 0.8) await ask(node, 'evm_setBalance', to, '0x64');
				const data = `0x${'ab'.repeat(Math.floor(next() * 40))}` as Hex;
				const gas = BigInt(60_000 + Math.floor(next() ** 2 * 3e6));
				const call = {
					from: sender.address,
					to,
					data,
					gas: `0x${gas.toString(16)}`,
				};
				if (traced) {
					counts.traces++;
					await settled(ask(node, 'debug_traceCall', call, 'pending'));
				}
				const raw = await sender.signTransaction({
					chainId: 31337,
					type: 'legacy',
					nonce: nonce++,
					to,
					data,
					gas,
					gasPrice: 2n * 10n ** 9n,
				});
				// the transaction does not wait for the trace to have ended
				const tracing = traceSome(node);
				hashes.push(await ask(node, 'eth_sendRawTransaction', raw));
				counts.transactions++;
				await tracing;
				await traceSome(node);
				roots.push(await node.getStateRoot());
				if (i === 2) {
					snapshot = await ask(node, 'evm_snapshot');
					nonceThen = nonce;
				}
				if (i === 4) {
					const reverting = ask(node, 'evm_revert', snapshot);
					await Promise.all([traceSome(node), reverting]);
					nonce = nonceThen;
					hashes.length = nonceThen;
				}
			}
			const dump = JSON.stringify(await node.dumpState());
			await node.dispose();
			return {roots: roots.join(), dump, written: saved.written.join('\n')};
		};
		const [plain, watched] = [await run(false), await run(true)];
		for (const key of ['roots', 'dump', 'written'] as const)
			if (plain[key] !== watched[key])
				wrong.push(`seed ${seed}: another ${key}`);
	}
	out.twins = {wrong, ...counts};

	// ---- a call traced on evm2 ends as the node's own eth_call does ----
	{
		const differ: string[] = [];
		let compared = 0;
		let reverted = 0;
		for (let seed = 1; seed <= seeds * 3; seed++) {
			const next = random(seed + 5000);
			const node = await make({computeStateRoot: false});
			for (const t of targets)
				await ask(
					node,
					'evm_setCode',
					`0x${t}`,
					randomProgram(
						next,
						[...targets, NOBODY],
						3 + Math.floor(next() * 30),
					),
				);
			const call = {
				from: sender.address,
				to: `0x${targets[0]}`,
				gas: `0x${(100_000 + Math.floor(next() * 1e6)).toString(16)}`,
			};
			const {frames, failed, returnValue} = await ask(
				node,
				'debug_traceCall',
				call,
				'latest',
				{tracer: 'webevmOutlineTracer'},
			);
			// its `gas` comes on top of what a transaction pays first
			const own = await ask(
				node,
				'eth_call',
				{...call, gas: frames[0].gas},
				'latest',
			).then(
				(data) => [false, data],
				(e) => [true, e.data],
			);
			if (JSON.stringify(own) !== JSON.stringify([failed, returnValue]))
				differ.push(`seed ${seed}: ${own} and ${[failed, returnValue]}`);
			// and the gas, which eth_call does not say: mined, with the same limit
			const hash = await ask(
				node,
				'eth_sendRawTransaction',
				await sender.signTransaction({
					chainId: 31337,
					type: 'legacy',
					nonce: 0,
					to: call.to as Hex,
					gas: BigInt(call.gas),
					gasPrice: 2n * 10n ** 9n,
				}),
			);
			const {gas} = await ask(node, 'debug_traceTransaction', hash, {limit: 1});
			const {gasUsed} = await ask(node, 'eth_getTransactionReceipt', hash);
			if (gas !== Number(gasUsed)) differ.push(`seed ${seed}: gas`);
			compared++;
			if (failed) reverted++;
			await node.dispose();
		}
		out.calls = {compared, reverted, differ};
	}

	// ---- what arrives during a trace waits for its end, and sees nothing of it ----
	{
		const during = async (traced: boolean) => {
			const node = await make();
			await ask(node, 'evm_setCode', LOOPS, LOOPS_CODE);
			const raw = (nonce: number) =>
				sender.signTransaction({
					chainId: 31337,
					type: 'legacy',
					nonce,
					to: LOOPS,
					data: turns(5000) as Hex,
					gas: 1_000_000n,
					gasPrice: 2n * 10n ** 9n,
				});
			const [first, second] = [await raw(0), await raw(1)];
			const hash = await ask(node, 'eth_sendRawTransaction', first);
			// loaded: the first trace is not in the queue before it is
			if (traced)
				await ask(node, 'debug_traceCall', {to: LOOPS, data: turns(1)});
			const order: string[] = [];
			const note = async (name: string, promise: Promise<unknown>) => {
				const said = await settled(promise);
				order.push(name);
				return `${name}: ${said}`;
			};
			const requests = [
				...(traced
					? [note('trace', ask(node, 'debug_traceTransaction', hash))]
					: []),
				note('balance', ask(node, 'eth_getBalance', sender.address, 'latest')),
				note('snapshot', ask(node, 'evm_snapshot')),
				note('send', ask(node, 'eth_sendRawTransaction', second)),
				note('mine', node.mine()),
				note('root', node.getStateRoot()),
				note(
					'call',
					ask(node, 'eth_call', {to: LOOPS, data: turns(1)}, 'latest'),
				),
				note('revert', ask(node, 'evm_revert', '0x0')),
				note('dump', node.dumpState()),
			];
			const said = (await Promise.all(requests)).slice(traced ? 1 : 0);
			await node.dispose();
			return {said: said.join('\n'), order: order.join(' ')};
		};
		const [plain, watched] = [await during(false), await during(true)];
		out.during = {same: plain.said === watched.said, order: watched.order};
	}

	// ---- a timer that mines while traces run ----
	{
		const node = await make({
			miningConfig: {type: 'interval', intervalMs: 5},
			blockEnv: undefined,
			stateHistory: {blocks: 400},
		});
		await ask(node, 'evm_setCode', LOOPS, LOOPS_CODE);
		const sent: Hex[] = [];
		let traces = 0;
		const until = performance.now() + 700;
		for (let nonce = 0; performance.now() < until; nonce++) {
			sent.push(
				await ask(
					node,
					'eth_sendRawTransaction',
					await sender.signTransaction({
						chainId: 31337,
						type: 'legacy',
						nonce,
						to: LOOPS,
						data: turns(2000) as Hex,
						gas: 1_000_000n,
						gasPrice: 2n * 10n ** 9n,
					}),
				),
			);
			const mined = sent.at(-3);
			if (mined && (await ask(node, 'eth_getTransactionReceipt', mined))) {
				await ask(node, 'debug_traceTransaction', mined);
				traces++;
			}
			// without it no timer would ever run
			await new Promise((resolve) => setTimeout(resolve));
		}
		await node.mine();
		// The state root is kept up to date by what each block says it changed. Loaded
		// from the state itself, it must come out the same.
		const again = await make({blockEnv: undefined});
		await again.loadState(await node.dumpState());
		const receipts = await Promise.all(
			sent.map((hash) => ask(node, 'eth_getTransactionReceipt', hash)),
		);
		out.interval = {
			traces,
			blocks: Number(await ask(node, 'eth_blockNumber')),
			allMined: receipts.every((r) => r?.status === '0x1'),
			sameRoot: (await node.getStateRoot()) === (await again.getStateRoot()),
		};
		await node.dispose();
		await again.dispose();
	}

	if (workerUrl) out.killed = await killedInTheMiddle(workerUrl);
	return out;
}

/** A tab closed during a trace, as the games run: the node in a Worker, saved in IndexedDB. */
async function killedInTheMiddle(workerUrl: string) {
	const db = `debug-trace-killed-${Math.random()}`;
	const start = async () => {
		const worker = new Worker(workerUrl);
		const {createWorkerNode} = await import('../../src/worker-client.js');
		const node = await createWorkerNode({
			worker,
			chainId: 31337,
			stateHistory: {blocks: 64},
			initialBalances: {[sender.address]: 10n ** 21n},
			// read by ./debug-trace-worker.ts, which makes the adapter there
			indexedDB: db,
		} as any);
		return {worker, node};
	};
	const {worker, node} = await start();
	await ask(node, 'evm_setCode', LOOPS, LOOPS_CODE);
	const hashes: Hex[] = [];
	for (let nonce = 0; nonce < 3; nonce++)
		hashes.push(
			await ask(
				node,
				'eth_sendRawTransaction',
				await sender.signTransaction({
					chainId: 31337,
					type: 'legacy',
					nonce,
					to: LOOPS,
					data: turns(100_000) as Hex,
					gas: 12_000_000n,
					gasPrice: 2n * 10n ** 9n,
				}),
			),
		);
	const before = JSON.stringify(await node.dumpState());
	let running = {worker, node};
	let cut = 0;
	let same = true;
	for (const delay of [0, 2, 5, 10, 20, 40]) {
		// the first one loads the tracer: the next is running when the Worker ends
		await ask(running.node, 'debug_traceTransaction', hashes[2], {limit: 1});
		let ended = false;
		void ask(running.node, 'debug_traceTransaction', hashes[2], {
			disableStack: true,
		}).then(() => (ended = true));
		await new Promise((resolve) => setTimeout(resolve, delay));
		if (!ended) cut++;
		running.worker.terminate();
		running = await start();
		same &&= JSON.stringify(await running.node.dumpState()) === before;
	}
	const again = running.node;
	const goesOn = (
		await ask(again, 'debug_traceTransaction', hashes[2], {limit: 2})
	).structLogs.length;
	await again.dispose();
	return {cut, same, goesOn};
}
