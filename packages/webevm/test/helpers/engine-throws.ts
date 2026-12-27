/**
 * engine-throws.ts: runs in the browser PAGE. What the node does when its engine FAILS
 * rather than answers (ADR 0025), and the point evaluation precompile (0x0a), which is how
 * webevm 0.18 met it. What it must say is in ../engine-throws.spec.ts.
 */
import {hexToBytes} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {consoleLog} from '../../src/console-log.js';
import {createNode} from '../../src/node.js';
import {debugTracer} from '../../src/debug-trace.js';
import {EngineFailure} from '../../src/engine-failure.js';
import {OverlayStorageStateManager} from '../../src/state-manager.js';
import type {Engine, NodeOptions, SlimNode} from '../../src/types.js';
import {random, randomProgram} from './random-programs.js';
import {memoryLog} from './undo-log-scenario.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Hex = `0x${string}`;
export interface EngineThrowsWorld {
	makeEngine: () => Promise<Engine | undefined>;
	evm2: Uint8Array;
}

const accounts = ['11', '22', '33'].map((byte) =>
	privateKeyToAccount(`0x${byte.repeat(32)}`),
);
const at = (n: string) => `0x${n.padStart(40, '0')}` as Hex;
const TARGETS = ['c000', 'c001', 'c002', 'c003'].map(at);
const PLAIN = at('5555');
const said = (promise: Promise<unknown>) =>
	promise.then(
		() => 'no error',
		(e) => `${e.code} ${e.message}`,
	);

/**
 * THE FAULT: the n-th access to the state from now on throws, while an execution, a read or
 * a cheat of the armed node runs. The accesses are those the engines make.
 */
class Faults {
	fired = 0;
	#armed: OverlayStorageStateManager | undefined;
	#left = 0;
	#restore: (() => void)[] = [];
	readonly #running = new Map<OverlayStorageStateManager, number>();

	constructor() {
		const proto = OverlayStorageStateManager.prototype as any;
		const replace = (name: string, make: (was: any) => any) => {
			const was = proto[name];
			proto[name] = make(was);
			this.#restore.push(() => (proto[name] = was));
		};
		const touch = (m: OverlayStorageStateManager) => {
			if (m !== this.#armed || !this.#running.get(m) || --this.#left > 0)
				return;
			this.#armed = undefined;
			this.fired++;
			throw new RangeError('the state could not be read');
		};
		for (const name of ['getAccount', 'getCode', 'getStorage', 'checkpoint'])
			replace(
				name,
				(was) =>
					async function (this: any, ...args: unknown[]) {
						touch(this);
						return was.apply(this, args);
					},
			);
		for (const name of [
			'setAccountAt',
			'setCodeAt',
			'setStorageAt',
			'storageAt',
			'clearStorageAt',
		])
			replace(
				name,
				(was) =>
					function (this: any, ...args: unknown[]) {
						touch(this);
						return was.apply(this, args);
					},
			);
		const running = this.#running;
		const add = (m: OverlayStorageStateManager, n: number) =>
			running.set(m, (running.get(m) ?? 0) + n);
		replace(
			'openUndo',
			(was) =>
				function (this: any) {
					const {keep, undo} = was.call(this);
					add(this, 1);
					const end = (done: () => void) => () => {
						add(this, -1);
						done();
					};
					return {keep: end(keep), undo: end(undo)};
				},
		);
		replace(
			'withChangeSetsSuspended',
			(was) =>
				async function (this: any, read: () => Promise<unknown>) {
					add(this, 1);
					try {
						return await was.call(this, read);
					} finally {
						add(this, -1);
					}
				},
		);
	}
	arm(m: OverlayStorageStateManager, after: number) {
		this.#armed = m;
		this.#left = after;
	}
	/** Whether it fired since it was armed. */
	disarm(): boolean {
		const fired = this.#armed === undefined;
		this.#armed = undefined;
		return fired;
	}
	restore() {
		for (const undo of this.#restore.reverse()) undo();
	}
}

/** Keys sorted, and lists whose order says nothing. */
const canonical = (value: any): any =>
	value === null || typeof value !== 'object'
		? value
		: Array.isArray(value)
			? value.map(canonical)
			: Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((key) => [
							key,
							key === 'storageCleared'
								? [...value[key]].sort()
								: canonical(value[key]),
						]),
				);

/** Each node with the state manager it made. */
const managers: OverlayStorageStateManager[] = [];
const watchManagers = () => {
	const proto = OverlayStorageStateManager.prototype as any;
	const was = proto.topAccountStack;
	proto.topAccountStack = function () {
		if (!managers.includes(this)) managers.push(this);
		return was.call(this);
	};
	return () => (proto.topAccountStack = was);
};

/**
 * Twin chains: one whose engine fails at random points, and one that is only sent what the
 * first kept. They must be the same after every step: state, history, receipts, root.
 */
async function twins({makeEngine, evm2}: EngineThrowsWorld, seeds: number) {
	const unwatch = watchManagers();
	const faults = new Faults();
	const count = {
		steps: 0,
		reads: 0,
		transactions: 0,
		batches: 0,
		cheats: 0,
		traces: 0,
		reloads: 0,
	};
	const wrong: string[] = [];
	const errors = new Set<string>();
	try {
		for (let seed = 1; seed <= seeds; seed++) {
			const next = random(seed);
			const up = (n: number) => Math.floor(next() * n);
			const pick = <T>(list: readonly T[]) => list[up(list.length)];
			const mode = pick(['auto', 'manual'] as const);
			const withHistory = next() < 0.6;
			const options: NodeOptions = {
				chainId: 31337,
				hardfork: pick(['cancun', 'prague', 'osaka'] as const),
				genesisTimestamp: 1n,
				blockEnv: {timestamp: 9n},
				computeStateRoot: next() < 0.4,
				miningConfig: {type: mode},
				...(withHistory && {stateHistory: {blocks: 8}}),
				debugTrace: () => debugTracer({wasm: evm2}),
				initialBalances: Object.fromEntries(
					accounts.map((a) => [a.address, 10n ** 21n]),
				),
			};
			const logs = next() < 0.5 ? [memoryLog(), memoryLog()] : [];
			const make = async (i: number) => {
				const from = managers.length;
				const engine = await makeEngine();
				const node = await createNode({
					...options,
					...(engine && {engine}),
					...(logs[i] && {persistence: logs[i].adapter as any}),
				});
				return {node, state: managers[from]};
			};
			let hurt = await make(0);
			let plain = await make(1);
			const ask = ({node}: typeof hurt, method: string, ...params: unknown[]) =>
				node.request({method, params}) as Promise<any>;
			const same = async (after: string) => {
				count.steps++;
				const dumps = await Promise.all(
					[hurt, plain].map(async ({node}) =>
						JSON.stringify([
							canonical(await node.dumpState()),
							options.computeStateRoot && (await node.getStateRoot()),
						]),
					),
				);
				if (dumps[0] === dumps[1] && hurt.state.depth === 1) return;
				wrong.push(`seed ${seed}, after ${after}`);
			};
			/** Asks it of the one that is hurt. The error, if the fault was in the way. */
			const failing = async (within: number, job: () => Promise<unknown>) => {
				faults.arm(hurt.state, 1 + up(within));
				const error = await job().then(
					() => undefined,
					(e) => e,
				);
				if (!faults.disarm()) return {error: undefined, refused: error};
				if (error)
					errors.add(
						`${error.code} ${error.message}`.replace(/0x[0-9a-f]{64}/, 'HASH'),
					);
				return {error, swallowed: error === undefined};
			};
			for (const target of TARGETS)
				for (const one of [hurt, plain]) {
					const code = randomProgram(
						random(seed * 100 + TARGETS.indexOf(target)),
						TARGETS.map((t) => t.slice(2)),
						20,
					);
					await ask(one, 'evm_setCode', target, code);
				}
			const nonceOf = async (i: number) =>
				Number(
					await ask(
						hurt,
						'eth_getTransactionCount',
						accounts[i].address,
						'latest',
					),
				);
			const sign = (i: number, nonce: number) =>
				accounts[i].signTransaction({
					chainId: 31337,
					type: 'eip1559',
					nonce,
					to: pick(TARGETS),
					data: `0x${'ab'.repeat(up(40))}`,
					value: BigInt(up(2)),
					gas: 200_000n + BigInt(up(500_000)),
					maxFeePerGas: 3n * 10n ** 9n,
					maxPriorityFeePerGas: 1n,
				});
			const mined: Hex[] = [];
			steps: for (let step = 0; step < 10; step++) {
				const kind = up(8);
				if (kind === 0) {
					const method = pick(['eth_call', 'eth_estimateGas']);
					const call = {from: accounts[0].address, to: pick(TARGETS)};
					const {error} = await failing(40, () =>
						ask(hurt, method, call, 'latest'),
					);
					if (error) count.reads++;
					await same(method);
					const answers = await Promise.all(
						[hurt, plain].map((one) =>
							ask(one, method, call, 'latest').catch((e) => e.message),
						),
					);
					if (answers[0] !== answers[1])
						wrong.push(`seed ${seed}, ${method} after a failure`);
				} else if (kind === 1) {
					const params = [
						pick(TARGETS),
						{balance: '0x9', code: '0x5f', storage: {'0x1': '0x05'}},
					];
					const {error} = await failing(6, () =>
						ask(hurt, 'evm_setAccount', ...params),
					);
					if (error) count.cheats++;
					else await ask(plain, 'evm_setAccount', ...params);
					await same('a cheat');
				} else if (kind === 2 && mined.length > 0 && withHistory) {
					const hash = pick(mined);
					const {error} = await failing(60, () =>
						ask(hurt, 'debug_traceTransaction', hash, {tracer: 'callTracer'}),
					);
					if (error) count.traces++;
					await same('a trace');
				} else if (kind === 3 && logs.length > 0) {
					count.reloads++;
					for (const {node} of [hurt, plain]) await node.dispose();
					hurt = await make(0);
					plain = await make(1);
					await same('a reload');
				} else if (mode === 'auto') {
					const i = up(3);
					const raw = await sign(i, await nonceOf(i));
					const send = (one: typeof hurt) =>
						ask(one, 'eth_sendRawTransaction', raw);
					const {error, swallowed} = await failing(pick([6, 60]), () =>
						send(hurt),
					);
					// The default EVM takes an error while it moves a value for a failed call.
					if (swallowed) break steps;
					if (error) {
						count.transactions++;
						await same('a failed transaction');
						// the same one, again
						await send(hurt).catch(() => {});
					}
					const hash = await send(plain).catch(() => undefined);
					if (hash) mined.push(hash);
					await same('a transaction');
				} else {
					const nonces = await Promise.all([0, 1, 2].map(nonceOf));
					const sent: {raw: Hex; hash: Hex; by: number}[] = [];
					for (let n = 3; n > 0; n--) {
						const i = up(3);
						const raw = await sign(i, nonces[i]++);
						const hash = await ask(hurt, 'eth_sendRawTransaction', raw);
						sent.push({raw, hash, by: i});
					}
					const {error, swallowed} = await failing(pick([40, 400]), () =>
						hurt.node.mine(),
					);
					if (swallowed) break steps;
					let kept = sent;
					if (error) {
						count.batches++;
						await same('a failed block');
						// the one it names is dropped, and the others wait. It names none when the node
						// could not read the state, and all of them wait.
						const failed = sent.findIndex(({hash}) =>
							error.message.includes(hash),
						);
						if (failed !== -1) {
							// sent again, it goes after them, and those of its sender run once it has
							kept = [...sent.filter((_, i) => i !== failed), sent[failed]];
							await ask(hurt, 'eth_sendRawTransaction', sent[failed].raw);
						} else if (!error.message.includes('failed on this block'))
							wrong.push(`seed ${seed}, ${error.message}`);
						const left = await said(hurt.node.mine());
						for (const {raw} of kept)
							await ask(plain, 'eth_sendRawTransaction', raw);
						if (left !== (await said(plain.node.mine())))
							wrong.push(`seed ${seed}, the next block: ${left}`);
						if (left !== 'no error') wrong.push(`seed ${seed}, ${left}`);
					} else {
						for (const {raw} of kept)
							await ask(plain, 'eth_sendRawTransaction', raw);
						await plain.node.mine();
					}
					mined.push(...kept.map(({hash}) => hash));
					await same('a block');
				}
			}
			for (const {node} of [hurt, plain]) await node.dispose();
			managers.length = 0;
		}
	} finally {
		faults.restore();
		unwatch();
	}
	return {...count, fired: faults.fired, wrong, errors: [...errors].sort()};
}

/** Whose nonce it is, what is mined and what waits, when one of a queue breaks the engine. */
async function queues({makeEngine}: EngineThrowsWorld) {
	const breaks = at('bad');
	const setUp = async (miningConfig: NodeOptions['miningConfig']) => {
		const inner = await makeEngine();
		const node: SlimNode = await createNode({
			chainId: 31337,
			miningConfig,
			initialBalances: Object.fromEntries(
				accounts.map((a) => [a.address, 10n ** 21n]),
			),
			stateHistory: {blocks: 4},
			...(inner && {engine: inner}),
		});
		const ask = (method: string, ...params: unknown[]) =>
			node.request({method, params}) as Promise<any>;
		await ask('evm_setCode', breaks, '0x60015f5500');
		// The engine throws after this contract has written.
		const proto = OverlayStorageStateManager.prototype;
		const was = proto.setStorageAt;
		proto.setStorageAt = function (address, slot, value) {
			was.call(this, address, slot, value);
			throw new Error('no memory left');
		};
		const sign = (i: number, nonce: number, to: Hex) =>
			accounts[i].signTransaction({
				chainId: 31337,
				type: 'eip1559',
				nonce,
				to,
				value: 1n,
				gas: 100_000n,
				maxFeePerGas: 3n * 10n ** 9n,
			});
		const send = async (i: number, nonce: number, to: Hex, sync = '') =>
			ask(`eth_sendRawTransaction${sync}`, await sign(i, nonce, to));
		const status = async (hashes: Hex[]) => {
			const out: string[] = [];
			for (const hash of hashes)
				out.push(
					(await ask('eth_getTransactionReceipt', hash))
						? 'mined'
						: (await ask('eth_getTransactionByHash', hash))
							? 'waits'
							: 'gone',
				);
			return out.join();
		};
		const look = async () => ({
			block: Number(await ask('eth_blockNumber')),
			got: Number(await ask('eth_getBalance', PLAIN, 'latest')),
			nonces: await Promise.all(
				accounts.map(async (a) =>
					Number(await ask('eth_getTransactionCount', a.address, 'latest')),
				),
			),
			slot: Number(await ask('eth_getStorageAt', breaks, '0x0', 'latest')),
		});
		return {
			node,
			ask,
			send,
			status,
			look,
			end: async () => {
				proto.setStorageAt = was;
				await node.dispose();
			},
		};
	};
	const out: Record<string, unknown> = {};
	const warn = console.warn;
	console.warn = () => {};
	try {
		for (const type of ['manual', 'interval'] as const) {
			const t = await setUp(
				type === 'manual' ? {type} : {type, intervalMs: 1e8},
			);
			const hashes = [
				await t.send(0, 0, PLAIN),
				await t.send(1, 0, breaks),
				await t.send(1, 1, PLAIN), // waits for the nonce of the one before it
				await t.send(2, 0, PLAIN),
			];
			const first = await said(t.node.mine());
			const after = {...(await t.look()), status: await t.status(hashes)};
			const second = await said(t.node.mine());
			out[type] = {
				first: first.replace(hashes[1], 'THE SECOND'),
				after,
				second,
				then: {...(await t.look()), status: await t.status(hashes)},
			};
			await t.end();
		}
		// one that was dropped, and came back with a revert, is not dropped for it again
		{
			const t = await setUp({type: 'manual'});
			const rich = await t.send(0, 0, PLAIN);
			const poor = await t.send(1, 0, PLAIN);
			await t.ask('evm_setBalance', accounts[1].address, '0x0');
			const id = await t.ask('evm_snapshot');
			await t.node.mine();
			const dropped = await t.status([rich, poor]);
			await t.ask('evm_revert', id);
			await t.ask('evm_setBalance', accounts[1].address, '0xde0b6b3a7640000');
			const broken = await t.send(2, 0, breaks);
			const error = (await said(t.node.mine())).replace(broken, 'THE THIRD');
			const after = await t.status([rich, poor]);
			await t.node.mine();
			out.stale = [dropped, error, after, await t.status([rich, poor])];
			await t.end();
		}
		// a call that waits for its receipt, while another in the queue breaks the engine
		const t = await setUp({type: 'manual'});
		const broken = await t.send(1, 0, breaks);
		out.sync = {
			first: (await said(t.send(0, 0, PLAIN, 'Sync'))).replace(
				broken,
				'THE OTHER',
			),
			again: await said(t.send(0, 0, PLAIN, 'Sync')),
			...(await t.look()),
		};
		out.itself = (await said(t.send(1, 0, breaks, 'Sync'))).replace(
			broken,
			'ITSELF',
		);
		// this call's own replaces one and cannot pay at its turn, and another breaks the
		// block: the caller hears of both, and the one it replaced waits again
		{
			const t = await setUp({type: 'manual'});
			const pays = (nonce: number, gwei: bigint) =>
				accounts[0].signTransaction({
					chainId: 31337,
					type: 'eip1559',
					nonce,
					to: PLAIN,
					value: 6n * 10n ** 17n,
					gas: 100_000n,
					maxFeePerGas: gwei * 10n ** 9n,
					maxPriorityFeePerGas: gwei,
				});
			await t.ask('evm_setBalance', accounts[0].address, '0xde0b6b3a7640000');
			const waiting = [
				await t.ask('eth_sendRawTransaction', await pays(0, 3n)),
				await t.send(0, 1, PLAIN),
			];
			const other = await t.send(1, 0, breaks);
			const error = await said(
				t.ask('eth_sendRawTransactionSync', await pays(1, 30n)),
			);
			out.both = [
				error
					.replace(other, 'THE OTHER')
					.replace(/(insufficient funds).*/s, '$1'),
				await t.status(waiting),
			];
			await t.end();
		}
		// one that takes the place of a waiting one, and breaks the engine
		const waiting = [await t.send(2, 0, PLAIN), await t.send(2, 1, PLAIN)];
		const instead = await accounts[2].signTransaction({
			chainId: 31337,
			type: 'eip1559',
			nonce: 0,
			to: breaks,
			value: 1n,
			gas: 100_000n,
			maxFeePerGas: 30n * 10n ** 9n,
			maxPriorityFeePerGas: 1n,
		});
		out.replaced = [
			(await said(t.ask('eth_sendRawTransactionSync', instead))).replace(
				/0x[0-9a-f]{64}/,
				'THE NEW ONE',
			),
			await t.status(waiting),
			await said(t.node.mine()),
			await t.status(waiting),
		];
		await t.end();
	} finally {
		console.warn = warn;
	}
	return out;
}

/**
 * An engine of the consumer's own: one that refuses a transaction by throwing before it
 * gives its promise, and one whose result cannot be used.
 */
async function ownEngines({makeEngine}: EngineThrowsWorld) {
	const bad = at('bad');
	const run = async (
		type: 'manual' | 'interval',
		change: (inner: Engine) => Partial<Engine>,
	) => {
		const inner = (await makeEngine())!;
		const engine = new Proxy(inner, {
			get(target, key, receiver) {
				const changed = change(inner) as any;
				const value =
					key in changed ? changed[key] : Reflect.get(target, key, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const node = await createNode({
			chainId: 31337,
			engine,
			consoleLog: consoleLog({onLog: () => {}}),
			miningConfig: type === 'manual' ? {type} : {type, intervalMs: 1e8},
			initialBalances: Object.fromEntries(
				accounts.map((a) => [a.address, 10n ** 21n]),
			),
		});
		const ask = (method: string, ...params: unknown[]) =>
			node.request({method, params}) as Promise<any>;
		const sign = (i: number, nonce: number, to: Hex, gwei = 3n) =>
			accounts[i].signTransaction({
				chainId: 31337,
				type: 'eip1559',
				nonce,
				to,
				gas: 100_000n,
				maxFeePerGas: gwei * 10n ** 9n,
				maxPriorityFeePerGas: gwei,
			});
		const waiting = [
			await ask('eth_sendRawTransaction', await sign(0, 0, PLAIN)),
			await ask('eth_sendRawTransaction', await sign(1, 0, PLAIN)),
		];
		// takes the place of the second
		const error = await said(
			ask('eth_sendRawTransactionSync', await sign(1, 0, bad, 9n)),
		);
		const there = async () => {
			const out: string[] = [];
			for (const hash of waiting)
				out.push(
					(await ask('eth_getTransactionReceipt', hash))
						? 'mined'
						: (await ask('eth_getTransactionByHash', hash))
							? 'waits'
							: 'gone',
				);
			return out.join();
		};
		const after = await there();
		const next = await said(node.mine());
		const then = await there();
		await node.dispose();
		return [error, after, next, then];
	};
	const toBad = (request: any) => request.tx.to?.toString() === bad;
	const refuses = (inner: Engine): Partial<Engine> => ({
		transact(request) {
			if (toBad(request)) throw new Error('not this one');
			return inner.transact(request);
		},
	});
	const silent = (inner: Engine): Partial<Engine> => ({
		async transact(request) {
			const {recordedCalls, ...result} = await inner.transact(request);
			return toBad(request) ? result : {...result, recordedCalls};
		},
	});
	/**
	 * Automine on, and transactions that wait and can run, as after an `evm_revert`: the
	 * first of account 0, to `bad`, and one of account 2 that skips nonces.
	 */
	const automine = async (change: (inner: Engine) => Partial<Engine>) => {
		const inner = (await makeEngine())!;
		let on = false;
		const engine = new Proxy(inner, {
			get(target, key, receiver) {
				const changed = on ? (change(inner) as any) : {};
				const value =
					key in changed ? changed[key] : Reflect.get(target, key, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		const node = await createNode({
			chainId: 31337,
			engine,
			consoleLog: consoleLog({onLog: () => {}}),
			initialBalances: Object.fromEntries(
				accounts.map((a) => [a.address, 10n ** 21n]),
			),
		});
		const ask = (method: string, ...params: unknown[]) =>
			node.request({method, params}) as Promise<any>;
		const sign = (i: number, nonce: number, to: Hex) =>
			accounts[i].signTransaction({
				chainId: 31337,
				type: 'eip1559',
				nonce,
				to,
				gas: 100_000n,
				maxFeePerGas: 3n * 10n ** 9n,
				maxPriorityFeePerGas: 1n,
			});
		const gap = await sign(2, 5, PLAIN);
		await ask('evm_setAutomine', false);
		const breaking = await ask('eth_sendRawTransaction', await sign(0, 0, bad));
		await ask('eth_sendRawTransaction', gap);
		const id = await ask('evm_snapshot');
		await ask('evm_setAutomine', true);
		await ask('evm_revert', id);
		on = true;
		const short = async (sent: Promise<unknown>) =>
			(await said(sent)).replace(breaking, 'THE FIRST');
		const nonce = async () =>
			Number(
				await ask('eth_getTransactionCount', accounts[0].address, 'pending'),
			);
		return {ask, sign, gap, short, nonce, dispose: () => node.dispose()};
	};
	const breaksOn = (inner: Engine): Partial<Engine> => ({
		transact(request) {
			if (toBad(request)) throw new EngineFailure(new Error('boom'));
			return inner.transact(request);
		},
	});
	const underAutomine: Record<string, unknown> = {};
	{
		// the next nonce, after one that breaks the engine: that one is dropped, not counted for ever
		const t = await automine(breaksOn);
		const next = await t.sign(0, 1, PLAIN);
		underAutomine.next = [
			await t.nonce(),
			(await t.short(t.ask('eth_sendRawTransaction', next))).slice(0, 22),
			await t.nonce(),
		];
		await t.dispose();
	}
	{
		// one that waits, sent again meanwhile, still waits
		const t = await automine(breaksOn);
		underAutomine.again = [
			await t.short(t.ask('eth_sendRawTransaction', t.gap)),
			await t.nonce(),
		];
		await t.dispose();
	}
	{
		// an answer that is not usable: no block, and the one just sent does not wait
		const t = await automine(silent);
		const other = await t.sign(1, 0, PLAIN);
		underAutomine.unusable = await t.short(
			t.ask('eth_sendRawTransaction', other),
		);
		underAutomine.sentAgain = await t.short(
			t.ask('eth_sendRawTransaction', other),
		);
		await t.dispose();
	}
	{
		// automine is not turned on by a request that fails
		const t = await automine(silent);
		await t.ask('evm_setAutomine', false);
		const failed = await t.short(t.ask('evm_setAutomine', true));
		underAutomine.turnedOn = [
			failed.includes('THE FIRST'),
			await t.ask('hardhat_getAutomine'),
			await t.short(t.ask('evm_setAutomine', true)),
			await t.ask('hardhat_getAutomine'),
		];
		await t.dispose();
	}
	return {
		underAutomine,
		refuses: await run('interval', refuses),
		silent: await run('manual', silent),
		silentOnTimer: await run('interval', silent),
	};
}

/** A valid proof, from go-ethereum's own tests of the precompile. */
const PROOF =
	'01e798154708fe7789429634053cbf9f99b619f9f084048927333fce637f549b564c0a11a0f704f4fc3e8acfe0f8245f0ad1347b378fbf96e206da11a5d3630624d25032e67a7e6a4910df5834b8fe70e6bcfeeac0352434196bdf4b2485d5a18f59a8d2a1a625a17f3fea0fe5eb8c896db3764f3185481bc22f91b4aaffcca25f26936857bc3a7c2539ea8ec3a952b7873033e038326e87ed3e1276fd140253fa08e9fc25fb2d9a98527fc22a2c9612fbeafdad446cbc7bcdbdcd780af2c16a';
const field = (from: number, bytes: number) =>
	PROOF.slice(from * 2, (from + bytes) * 2);
const changed = (byte: number, to: string) =>
	PROOF.slice(0, byte * 2) + to + PROOF.slice(byte * 2 + 2);
const INFINITY = `c0${'00'.repeat(47)}`;
const INFINITY_HASH =
	'010657f37554c781402a22917dee2f75def7ab966d7b770905398eba3c444014';
const INPUTS: Record<string, string> = {
	valid: PROOF,
	'the zero polynomial':
		INFINITY_HASH + field(32, 32) + '00'.repeat(32) + INFINITY + INFINITY,
	'another value': changed(95, '03'),
	'another place': changed(63, '07'),
	'another proof': changed(191, '6b'),
	'the proof negated': changed(144, 'a7'),
	'another hash': changed(1, 'e8'),
	'another version': changed(0, '02'),
	'a value over the field': changed(64, 'ff'),
	'a place over the field': changed(32, 'ff'),
	'a proof that is not compressed': changed(144, '27'),
	'a zero proof': PROOF.slice(0, 288) + '00'.repeat(48),
	'a byte less': PROOF.slice(2),
	'a byte more': `${PROOF}00`,
	nothing: '',
};

/** Each answer of the precompile, asked and mined, through a contract. */
async function pointEvaluation({makeEngine, evm2}: EngineThrowsWorld) {
	const engine = await makeEngine();
	const node = await createNode({
		chainId: 31337,
		stateHistory: {blocks: 64},
		initialBalances: {[accounts[0].address]: 10n ** 21n},
		debugTrace: () => debugTracer({wasm: evm2}),
		...(engine && {engine}),
	});
	const ask = (method: string, ...params: unknown[]) =>
		node.request({method, params}) as Promise<any>;
	const caller = at('ca11');
	// calls 0x0a with its calldata and 100,000 gas; stores the success, and logs the 64 bytes of the answer
	await ask(
		'evm_setCode',
		caller,
		'0x365f5f3760405f365f5f600a620186a0f15f5560405fa000',
	);
	const out: Record<string, unknown> = {};
	let nonce = 0;
	for (const [name, input] of Object.entries(INPUTS)) {
		const asked = await said(
			ask('eth_call', {to: at('a'), data: `0x${input}`}, 'latest'),
		);
		const hash = await ask(
			'eth_sendRawTransaction',
			await accounts[0].signTransaction({
				chainId: 31337,
				type: 'eip1559',
				nonce: nonce++,
				to: caller,
				data: `0x${input}`,
				gas: 300_000n,
				maxFeePerGas: 3n * 10n ** 9n,
			}),
		);
		const receipt = await ask('eth_getTransactionReceipt', hash);
		out[name] = {
			asked,
			success: Number(await ask('eth_getStorageAt', caller, '0x0', 'latest')),
			gas: Number(receipt.gasUsed),
			answer: receipt.logs[0].data,
			// a trace runs on evm2, and must end as the receipt says
			trace: await said(ask('debug_traceTransaction', hash)),
		};
	}
	await node.dispose();
	return out;
}

/** Chains that 0.18's open checkpoint hurt, as it saved them. */
async function hurtChains({makeEngine}: EngineThrowsWorld, saved: any[]) {
	const out: unknown[] = [];
	for (const {store, by, ...settings} of saved) {
		const records = store.records.map((r: any) =>
			r.kind === 'block'
				? {
						...r,
						transactions: r.transactions.map((t: any) => ({
							...t,
							raw: hexToBytes(t.raw),
						})),
					}
				: r,
		);
		const engine = await makeEngine();
		const about = `${by}${settings.stateHistory ? ', history' : ''}${settings.computeStateRoot ? ', roots' : ''}`;
		try {
			const node = await createNode({
				chainId: 31337,
				computeStateRoot: settings.computeStateRoot,
				genesisTimestamp: 1n,
				blockEnv: {timestamp: 9n},
				initialBalances: {[accounts[0].address]: 10n ** 21n},
				...(settings.stateHistory && {stateHistory: {blocks: 16}}),
				persistence: memoryLog({...store, records}).adapter as any,
				...(engine && {engine}),
			});
			const ask = (method: string, ...params: unknown[]) =>
				node.request({method, params}) as Promise<any>;
			const nonce = async () =>
				Number(
					await ask('eth_getTransactionCount', accounts[0].address, 'latest'),
				);
			const opened = [Number(await ask('eth_blockNumber')), await nonce()];
			// the transaction that hurt it, and one after it
			for (const to of [`0x${'44'.repeat(20)}` as Hex, PLAIN])
				await ask(
					'eth_sendRawTransaction',
					await accounts[0].signTransaction({
						chainId: 31337,
						type: 'eip1559',
						nonce: await nonce(),
						to,
						gas: 300_000n,
						maxFeePerGas: 3n * 10n ** 9n,
					}),
				);
			out.push([
				about,
				'opened at block, nonce',
				...opened,
				'goes on to',
				Number(await ask('eth_blockNumber')),
			]);
			await node.dispose();
		} catch (e) {
			out.push([about, (e as Error).message.slice(0, 80)]);
		}
	}
	return out;
}

/** A request that is malformed is refused as such, and never reaches the engine. */
async function badRequests({makeEngine, evm2}: EngineThrowsWorld) {
	const engine = await makeEngine();
	const node = await createNode({
		chainId: 31337,
		debugTrace: () => debugTracer({wasm: evm2}),
		...(engine && {engine}),
	});
	const out: Record<string, string> = {};
	for (const method of ['eth_call', 'eth_estimateGas'])
		for (const value of [-1, '-1'])
			out[`${method} ${JSON.stringify(value)}`] = await said(
				node.request({method, params: [{to: PLAIN, value}, 'latest']}),
			);
	for (const [name, more] of Object.entries({
		'a BigInt': {value: 5n},
		'an entry that is null': {accessList: [null]},
		'keys that are no list': {accessList: [{address: PLAIN, storageKeys: 'x'}]},
		'an authorization that is null': {authorizationList: [null]},
		'no list': {authorizationList: 'x'},
	}))
		out[`debug_traceCall ${name}`] = await said(
			node.request({
				method: 'debug_traceCall',
				params: [{to: PLAIN, ...more}, 'latest'],
			}),
		);
	await node.dispose();
	return out;
}

export async function runEngineThrows(
	world: EngineThrowsWorld,
	{seeds, saved}: {seeds: number; saved: any[]},
) {
	return {
		precompile: await pointEvaluation(world),
		queues: await queues(world),
		badRequests: await badRequests(world),
		own: (await world.makeEngine()) && (await ownEngines(world)),
		hurt: await hurtChains(world, saved),
		twins: await twins(world, seeds),
	};
}
