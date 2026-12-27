/**
 * WHAT A NODE MUST DO WITH ITS QUEUE (ADR 0022, 0027), written a second time as a small model,
 * and random sequences of sends, switches, mines, snapshots, reverts and reloads held to it
 * after every step. Used by the page of ../automine.spec.ts, and by Node on many more seeds.
 */
import {keccak256} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {random} from './random-programs.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Hex = `0x${string}`;
const people = ['11', '22', '33'].map((byte) =>
	privateKeyToAccount(`0x${byte.repeat(32)}`),
);
const EMPTY = `0x${'e0'.repeat(20)}` as Hex;
const GWEI = 10n ** 9n;
/** What a transfer costs, and the most it can. The base fee is 1 gwei, the tip 1. */
const PRICE = 2n * GWEI;
const GAS = 21_000n;
const LIMIT = 30_000n;

interface Tx {
	hash: Hex;
	from: number;
	nonce: number;
	to: Hex;
	value: bigint;
	cap: bigint;
	tip: bigint;
}
interface World {
	nonces: number[];
	money: Record<string, bigint>;
	head: number;
	/** Hash to [block, index]. */
	mined: Record<string, [number, number]>;
	queue: Tx[];
}
const copy = (w: World): World => ({
	nonces: [...w.nonces],
	money: {...w.money},
	head: w.head,
	mined: {...w.mined},
	queue: [...w.queue],
});
const upfront = (t: Tx) => LIMIT * t.cap + t.value;

export type Mode = 'auto' | 'manual' | 'interval';

/** The rules. */
class Model {
	automine: boolean;
	world: World;
	readonly mode: Mode;
	readonly baseFee: bigint;
	constructor(world: World, mode: Mode, baseFee: bigint) {
		this.world = world;
		this.mode = mode;
		this.automine = mode === 'auto';
		this.baseFee = baseFee;
	}
	of = (t: Tx) => people[t.from].address.toLowerCase();
	canRun(t: Tx): string | undefined {
		const nonce = this.world.nonces[t.from];
		if (t.nonce < nonce) return 'nonce too low';
		if (t.nonce > nonce) return 'nonce too high';
		if ((this.world.money[this.of(t)] ?? 0n) < upfront(t))
			return 'insufficient funds';
		return undefined;
	}
	run(t: Tx) {
		const {world} = this;
		const price = t.tip + this.baseFee < t.cap ? t.tip + this.baseFee : t.cap;
		world.money[this.of(t)] -= GAS * price + t.value;
		world.money[t.to] = (world.money[t.to] ?? 0n) + t.value;
		world.nonces[t.from]++;
	}
	/** One block with what can run of the queue. The rest waits for a nonce, or is dropped. */
	mine() {
		const {world} = this;
		const block = ++world.head;
		let index = 0;
		let rest = world.queue;
		for (;;) {
			const waiting: Tx[] = [];
			let ran = false;
			for (const t of rest) {
				const no = this.canRun(t);
				if (no === 'nonce too high') waiting.push(t);
				else if (no === undefined) {
					this.run(t);
					world.mined[t.hash] = [block, index++];
					ran = true;
				}
			}
			rest = waiting;
			if (!ran || rest.length === 0) break;
		}
		world.queue = rest;
	}
	/**
	 * What becomes of `t` at its turn, had all that can run before it run: it runs, it waits
	 * for a nonce, or it cannot run. And whether the money for it is there by then.
	 */
	atItsTurn(t: Tx, queue: Tx[]) {
		const then = new Model(copy(this.world), this.mode, this.baseFee);
		let rest = queue;
		for (;;) {
			const waiting: Tx[] = [];
			let ran = false;
			for (const q of rest) {
				const no = then.canRun(q);
				if (no === 'nonce too high') waiting.push(q);
				else if (q === t)
					return {becomes: no ?? 'runs', funded: no === undefined};
				else if (no === undefined) {
					then.run(q);
					ran = true;
				}
			}
			rest = waiting;
			if (!ran || rest.length === 0) break;
		}
		return {
			becomes: 'waits',
			funded: (then.world.money[then.of(t)] ?? 0n) >= upfront(t),
		};
	}
	underpriced(t: Tx, first: Tx): boolean {
		const raised = (fee: bigint) => fee + (fee + 9n) / 10n;
		return t.cap < raised(first.cap) || t.tip < raised(first.tip);
	}
	send(t: Tx, sync: boolean): string {
		const {world} = this;
		const first = world.queue.find(
			(q) => q.from === t.from && q.nonce === t.nonce,
		);
		const again = first?.hash === t.hash;
		if (this.automine) {
			// The same as alone when nothing waits. Otherwise what waits, and can run, goes first.
			const queue = first
				? world.queue.map((q) => (q === first ? t : q))
				: [...world.queue, t];
			const {becomes} = this.atItsTurn(t, queue);
			if (becomes !== 'runs') {
				if (becomes === 'waits')
					return again && !sync ? 'ok' : 'nonce too high';
				// it will not run, and its sender is told: it does not wait any more
				if (again) world.queue = world.queue.filter((q) => q !== first);
				return becomes;
			}
			if (first && !again && this.underpriced(t, first))
				return 'replacement transaction underpriced';
			world.queue = queue;
			this.mine();
			if (world.mined[t.hash]) return 'ok';
			// those before it took the money
			if (first && !again) world.queue.unshift(first);
			return 'insufficient funds';
		}
		if (!again) {
			const no = this.canRun(t);
			if (no === 'nonce too low') return no;
			const queue = first
				? world.queue.map((q) => (q === first ? t : q))
				: [...world.queue, t];
			if (
				(world.money[this.of(t)] ?? 0n) < upfront(t) &&
				!(queue.length > 1 && this.atItsTurn(t, queue).funded)
			)
				return 'insufficient funds';
			if (first && this.underpriced(t, first))
				return 'replacement transaction underpriced';
			world.queue = queue;
		}
		if (!sync) return 'ok';
		this.mine();
		if (world.mined[t.hash]) return 'ok';
		if (!world.queue.some((q) => q.hash === t.hash)) {
			if (first && !again) world.queue.unshift(first);
			return 'insufficient funds';
		}
		// it waits, but its caller does not
		world.queue = first
			? world.queue.map((q) => (q.hash === t.hash ? first : q))
			: world.queue.filter((q) => q.hash !== t.hash);
		return 'nonce too high';
	}
	setAutomine(on: boolean) {
		this.automine = on;
		if (!on) return;
		const {queue} = this.world;
		if (queue.some((t) => this.canRun(t) === undefined)) this.mine();
		// no block, but what a block would drop is dropped
		else
			this.world.queue = queue.filter(
				(t) => this.canRun(t) === 'nonce too high',
			);
	}
}

export interface ModelSetup {
	createNode: (options: any) => Promise<any>;
	makeEngine: () => Promise<any>;
	/** A persistence adapter that keeps what it is given: a log, or whole dumps. */
	store: (log: boolean) => any;
}

export async function runAutomineModel(
	{createNode, makeEngine, store}: ModelSetup,
	{from, count}: {from: number; count: number},
) {
	const wrong: string[] = [];
	const ran: Record<string, number> = {};
	const bump = (what: string) => (ran[what] = (ran[what] ?? 0) + 1);
	for (let seed = from; seed < from + count; seed++) {
		const next = random(seed);
		const up = (n: number) => Math.floor(next() * n);
		const pick = <T>(list: readonly T[]) => list[up(list.length)];
		const mode = pick<Mode>(['auto', 'manual', 'interval']);
		const isLog = next() < 0.5;
		const adapter = store(isLog);
		const history = next() < 0.5;
		const start = 10n ** 18n;
		const money = Object.fromEntries(
			people.map((p, i) => [p.address.toLowerCase(), i === 2 ? 0n : start]),
		);
		const open = async () => {
			const engine = await makeEngine();
			return createNode({
				chainId: 31337,
				miningConfig:
					mode === 'interval' ? {type: mode, intervalMs: 1e9} : {type: mode},
				initialBalances: money,
				persistence: adapter,
				...(history && {stateHistory: {blocks: 4}}),
				...(engine && {engine}),
			});
		};
		let node = await open();
		const ask = (method: string, ...params: unknown[]): Promise<any> =>
			node.request({method, params});
		const {baseFeePerGas} = await ask('eth_getBlockByNumber', 'latest', false);
		const model = new Model(
			{nonces: [0, 0, 0], money: {...money}, head: 0, mined: {}, queue: []},
			mode,
			BigInt(baseFeePerGas),
		);
		const snapshots: {id: string; world: World}[] = [];
		const sent: Tx[] = [];
		const raws: Record<string, Hex> = {};
		/** What a whole-dump store holds: the state after the last block. */
		let dumped = copy(model.world);
		const trail: string[] = [];
		const {warn} = console;
		console.warn = () => {};
		try {
			for (let step = 0; step < 24; step++) {
				const headBefore = model.world.head;
				const kind = up(20);
				let expected = 'ok';
				let got = 'ok';
				const said = (p: Promise<unknown>) =>
					p.then(
						() => 'ok',
						(e: Error) => e.message,
					);
				let what: string;
				let reverted = false;
				if (kind < 10) {
					let t: Tx;
					if (sent.length > 0 && next() < 0.12) t = pick(sent);
					else {
						const i = up(3);
						const waits = model.world.queue.filter((q) => q.from === i);
						const nonce =
							waits.length > 0 && next() < 0.3
								? pick(waits).nonce
								: model.world.nonces[i] +
									pick([0, 0, waits.length, waits.length, 1, 2]);
						const to = pick([
							EMPTY,
							people[2].address.toLowerCase() as Hex,
							people[2].address.toLowerCase() as Hex,
						]);
						const value = pick([
							1n,
							start / 10n,
							start / 2n,
							(start * 9n) / 10n,
						]);
						const bumped = pick([1n, 1n, 2n]);
						const cap = 20n * GWEI * bumped;
						const tip = GWEI * bumped;
						const raw = await people[i].signTransaction({
							chainId: 31337,
							type: 'eip1559',
							nonce,
							to,
							value,
							gas: LIMIT,
							maxFeePerGas: cap,
							maxPriorityFeePerGas: tip,
						});
						const hash = keccak256(raw);
						raws[hash] = raw;
						t = {hash, from: i, nonce, to, value, cap, tip};
						if (!sent.some((q) => q.hash === hash)) sent.push(t);
					}
					const sync = next() < 0.25;
					what = `${sync ? 'sendSync' : 'send'} ${t.from}/${t.nonce}`;
					expected = model.send(t, sync);
					got = await said(
						ask(
							sync ? 'eth_sendRawTransactionSync' : 'eth_sendRawTransaction',
							raws[t.hash],
						),
					);
				} else if (kind < 14) {
					const on = next() < 0.5;
					what = `automine ${on}`;
					model.setAutomine(on);
					got = await said(
						ask(pick(['evm_setAutomine', 'anvil_setAutomine']), on),
					);
				} else if (kind < 16) {
					const blocks = pick([1, 1, 3]);
					what = `mine ${blocks}`;
					for (let n = 0; n < blocks; n++) model.mine();
					got = await said(ask('evm_mine', {blocks}));
				} else if (kind === 16) {
					what = 'snapshot';
					snapshots.push({
						id: await ask('evm_snapshot'),
						world: copy(model.world),
					});
				} else if (kind === 17 && snapshots.length > 0) {
					what = 'revert';
					const at = up(snapshots.length);
					const {id, world} = snapshots[at];
					snapshots.length = at;
					model.world = copy(world);
					reverted = true;
					got = await said(ask('evm_revert', id));
				} else if (kind === 18) {
					// The queue and the setting are not saved. A log has every block and cheat, a
					// whole dump what there was after the last block.
					what = 'reload';
					await node.dispose();
					node = await open();
					model.world = {...copy(isLog ? model.world : dumped), queue: []};
					model.automine = mode === 'auto';
					snapshots.length = 0;
				} else {
					const i = up(3);
					what = `money of ${i}`;
					const amount = pick([0n, start / 5n, start]);
					model.world.money[people[i].address.toLowerCase()] = amount;
					got = await said(
						ask(
							'evm_setBalance',
							people[i].address,
							`0x${amount.toString(16)}`,
						),
					);
				}
				bump(what.split(' ')[0]);
				if (expected !== 'ok') bump(expected);
				if (model.world.head !== headBefore || reverted)
					dumped = copy(model.world);
				trail.push(what);

				const problems: string[] = [];
				if (expected === 'ok' ? got !== 'ok' : !got.includes(expected))
					problems.push(`expected ${expected}, got ${got.slice(0, 120)}`);
				const {world} = model;
				const head = Number(await ask('eth_blockNumber'));
				if (head !== world.head)
					problems.push(`head ${head} not ${world.head}`);
				if ((await ask('hardhat_getAutomine')) !== model.automine)
					problems.push('the setting');
				for (const [i, p] of people.entries()) {
					const nonce = Number(
						await ask('eth_getTransactionCount', p.address, 'latest'),
					);
					if (nonce !== world.nonces[i])
						problems.push(`nonce of ${i}: ${nonce} not ${world.nonces[i]}`);
					let pending = world.nonces[i];
					while (world.queue.some((q) => q.from === i && q.nonce === pending))
						pending++;
					const said = Number(
						await ask('eth_getTransactionCount', p.address, 'pending'),
					);
					if (said !== pending)
						problems.push(`pending nonce of ${i}: ${said} not ${pending}`);
				}
				for (const [address, amount] of Object.entries(world.money))
					if (BigInt(await ask('eth_getBalance', address, 'latest')) !== amount)
						problems.push(`the money of ${address}`);
				for (const t of sent) {
					const receipt = await ask('eth_getTransactionReceipt', t.hash);
					const where = receipt
						? `${Number(receipt.blockNumber)}/${Number(receipt.transactionIndex)}`
						: undefined;
					const known = await ask('eth_getTransactionByHash', t.hash);
					const should = world.mined[t.hash]?.join('/');
					if (where !== should)
						problems.push(`${t.from}/${t.nonce} is in ${where}, not ${should}`);
					const waits = world.queue.some((q) => q.hash === t.hash);
					if (!!known !== (waits || should !== undefined))
						problems.push(`${t.from}/${t.nonce} known: ${!!known}`);
				}
				if (world.queue.length > 0) bump('steps with a queue');
				if (model.automine && world.queue.length > 0)
					bump('steps with a queue under automine');
				if (problems.length > 0) {
					wrong.push(
						`seed ${seed} (${mode}, ${isLog ? 'log' : 'dumps'}) after ${trail.join(', ')}: ${problems.slice(0, 4).join('; ')}`,
					);
					break;
				}
			}
		} finally {
			console.warn = warn;
		}
		await node.dispose();
	}
	return {wrong, ran};
}
