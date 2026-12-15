/**
 * persistence-log-scenario.ts: what the persistence-log batteries share (ADR
 * 0019): a SCENARIO that produces every kind of log record, a FINGERPRINT of
 * everything a consumer can read off a node (so "the reloaded chain is the same
 * chain" is one comparison), and an IN-MEMORY LOG ADAPTER that can be made to
 * die at any point a tab can die, so each crash point is a deterministic test.
 *
 * The memory adapter is also the proof that a consumer can write a
 * `LogPersistenceAdapter` from the documented contract alone: it implements
 * exactly what `src/types.ts` asks for and nothing the IndexedDB adapter does.
 */
import type {
	LogPersistenceAdapter,
	PersistedLog,
	PersistedLogRecord,
	SerializedState,
	SlimNode,
	NodeOptions,
} from '../../src/index.js';
import {
	createWalletClient,
	custom,
	encodeFunctionData,
	type Hex,
	type WalletClient,
} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {counterAbi, counterBytecode} from './counter.js';

export const CHAIN_ID = 31337;
export const PK =
	'0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
/** A second key, which signs the trusted-sender transaction it does not send. */
export const PK2 =
	'0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
export const account = privateKeyToAccount(PK);
export const account2 = privateKeyToAccount(PK2);
export const chain = {
	id: CHAIN_ID,
	name: 'slim',
	nativeCurrency: {name: 'E', symbol: 'E', decimals: 18},
	rpcUrls: {default: {http: []}},
} as const;

/** Distinctive block environment, so a reload that loses it shows. */
export const COINBASE = '0x00000000000000000000000000000000c0c0c0c0';
export const PREV_RANDAO =
	'0xabababababababababababababababababababababababababababababababab';

/** Options every scenario node is created with (an engine is added per run). */
export function scenarioOptions(extra: NodeOptions = {}): NodeOptions {
	return {
		chainId: CHAIN_ID,
		senderMode: 'trusted',
		initialBalances: {
			[account.address]: 10n ** 24n,
			[account2.address]: 10n ** 24n,
		},
		blockEnv: {coinbase: COINBASE, prevRandao: PREV_RANDAO},
		stateHistory: {blocks: 16},
		...extra,
	};
}

/**
 * A contract whose every call REVERTS (runtime `PUSH1 0 PUSH1 0 REVERT`), for a
 * mined transaction with status 0.
 */
export const REVERTER_INIT = '0x6460006000fd6000526005601bf3' as Hex;
const FEED = '0x000000000000000000000000000000000000feed';
const CHEATED = '0x00000000000000000000000000000000000c4ea7';
const CLAIMED = '0x00000000000000000000000000000000c1a14ed0';
const SET_ACCOUNT = '0x0000000000000000000000000000000000acc0de';

export function walletFor(node: SlimNode): WalletClient<any, any, any> {
	return createWalletClient({
		account,
		chain,
		transport: custom(
			{request: ({method, params}: any) => node.request({method, params})},
			{retryCount: 0},
		),
	});
}

/** What a scenario step can reach. */
export interface ScenarioContext {
	node: SlimNode;
	wallet: WalletClient<any, any, any>;
	counter?: Hex;
	reverter?: Hex;
	snapshotId?: string;
}

export interface ScenarioStep {
	name: string;
	run(ctx: ScenarioContext): Promise<void>;
}

async function rpc(node: SlimNode, method: string, params: unknown[] = []) {
	return node.request({method, params}) as Promise<any>;
}

async function receiptOf(node: SlimNode, hash: string): Promise<any> {
	return rpc(node, 'eth_getTransactionReceipt', [hash]);
}

async function increment(ctx: ScenarioContext): Promise<void> {
	await ctx.wallet.sendTransaction({
		account,
		chain,
		to: ctx.counter!,
		data: encodeFunctionData({abi: counterAbi, functionName: 'increment'}),
	});
}

/**
 * THE SCENARIO: every kind of record, and every way a block is mined, in an
 * order where a replay that put a cheat after the block it precedes (or lost a
 * timestamp, or a sender) would change what a later block does. Run on a node
 * created with {@link scenarioOptions} (auto mining, trusted sender mode).
 */
export const SCENARIO: ScenarioStep[] = [
	{
		name: 'deploy a contract (creation, a block with a created address)',
		async run(ctx) {
			const hash = await ctx.wallet.deployContract({
				account,
				chain,
				abi: counterAbi,
				bytecode: counterBytecode as Hex,
			});
			ctx.counter = (await receiptOf(ctx.node, hash)).contractAddress;
		},
	},
	{
		name: 'two transactions emitting logs',
		async run(ctx) {
			await increment(ctx);
			await increment(ctx);
		},
	},
	{
		name: 'a value transfer',
		async run(ctx) {
			await ctx.wallet.sendTransaction({
				account,
				chain,
				to: FEED,
				value: 7777n,
			});
		},
	},
	{
		name: 'a reverted transaction (status 0, mined)',
		async run(ctx) {
			const hash = await ctx.wallet.sendTransaction({
				account,
				chain,
				data: REVERTER_INIT,
			});
			ctx.reverter = (await receiptOf(ctx.node, hash)).contractAddress;
			const failed = await ctx.wallet.sendTransaction({
				account,
				chain,
				to: ctx.reverter!,
				gas: 100_000n,
			});
			const r = await receiptOf(ctx.node, failed);
			if (r.status !== '0x0')
				throw new Error(`the reverted transaction has status ${r.status}`);
		},
	},
	{
		name: 'an empty block from node.mine()',
		async run(ctx) {
			await ctx.node.mine();
		},
	},
	{
		name: 'an empty block from evm_mine',
		async run(ctx) {
			await rpc(ctx.node, 'evm_mine');
		},
	},
	{
		name: 'evm_setNextBlockTimestamp, then a transaction',
		async run(ctx) {
			const head = await rpc(ctx.node, 'eth_getBlockByNumber', [
				'latest',
				false,
			]);
			await rpc(ctx.node, 'evm_setNextBlockTimestamp', [
				Number(BigInt(head.timestamp)) + 1000,
			]);
			await increment(ctx);
		},
	},
	{
		name: 'evm_increaseTime, then evm_mine',
		async run(ctx) {
			await rpc(ctx.node, 'evm_increaseTime', [3600]);
			await rpc(ctx.node, 'evm_mine');
		},
	},
	{
		name: 'anvil_mine of 3 blocks at an interval of 7 seconds',
		async run(ctx) {
			await rpc(ctx.node, 'anvil_mine', ['0x3', '0x7']);
		},
	},
	{
		name: 'a block timestamp interval for two blocks, then removed',
		async run(ctx) {
			await rpc(ctx.node, 'anvil_setBlockTimestampInterval', [13]);
			await rpc(ctx.node, 'evm_mine');
			await increment(ctx);
			await rpc(ctx.node, 'anvil_removeBlockTimestampInterval');
		},
	},
	{
		name: 'evm_mine of 2 blocks from a timestamp',
		async run(ctx) {
			const head = await rpc(ctx.node, 'eth_getBlockByNumber', [
				'latest',
				false,
			]);
			await rpc(ctx.node, 'evm_mine', [
				{timestamp: Number(BigInt(head.timestamp)) + 50_000, blocks: 2},
			]);
		},
	},
	{
		name: 'evm_setBalance and hardhat_setNonce between blocks',
		async run(ctx) {
			await rpc(ctx.node, 'evm_setBalance', [CHEATED, '0x1234']);
			await rpc(ctx.node, 'hardhat_setNonce', [CHEATED, '0x9']);
		},
	},
	{
		name: 'anvil_setCode, evm_setStorageAt on the counter, evm_setAccount',
		async run(ctx) {
			await rpc(ctx.node, 'anvil_setCode', [CHEATED, '0x600160005260206000f3']);
			// The counter's `number` (slot 0) jumps to 100: the next increment's log
			// says 101 only if the replay applies this BEFORE that block.
			await rpc(ctx.node, 'evm_setStorageAt', [
				ctx.counter!,
				'0x0',
				'0x' + (100).toString(16).padStart(64, '0'),
			]);
			await rpc(ctx.node, 'evm_setAccount', [
				SET_ACCOUNT,
				{
					balance: '0x10',
					nonce: '0x2',
					code: '0x6000',
					storage: {'0x1': '0x' + '22'.padStart(64, '0')},
				},
			]);
		},
	},
	{
		name: 'a transaction reading the cheated storage',
		async run(ctx) {
			await increment(ctx);
		},
	},
	{
		name: 'a trusted-sender transaction (claimed sender, another signer)',
		async run(ctx) {
			// The claimed sender is funded by a cheat and signs nothing: the
			// signature is account2's, which the node never recovers.
			await rpc(ctx.node, 'anvil_setBalance', [
				CLAIMED,
				'0x' + (10n ** 20n).toString(16),
			]);
			const raw = await account2.signTransaction({
				chainId: CHAIN_ID,
				type: 'eip1559',
				nonce: 0,
				to: FEED,
				value: 5n,
				gas: 21_000n,
				maxFeePerGas: 3_000_000_000n,
				maxPriorityFeePerGas: 1_000_000_000n,
			});
			const r = await rpc(ctx.node, 'evm_sendRawTransactionSyncAs', [
				raw,
				CLAIMED,
			]);
			if (r.from.toLowerCase() !== CLAIMED.toLowerCase())
				throw new Error(`the trusted-sender receipt is from ${r.from}`);
		},
	},
	{
		name: 'an eth_sendRawTransaction (not sync)',
		async run(ctx) {
			const req = await ctx.wallet.prepareTransactionRequest({
				account,
				chain,
				to: ctx.counter!,
				data: encodeFunctionData({abi: counterAbi, functionName: 'increment'}),
			});
			const raw = await ctx.wallet.signTransaction(req as any);
			await rpc(ctx.node, 'eth_sendRawTransaction', [raw]);
		},
	},
	{
		name: 'evm_snapshot, a transaction, evm_revert',
		async run(ctx) {
			ctx.snapshotId = await rpc(ctx.node, 'evm_snapshot');
			await increment(ctx);
			if ((await rpc(ctx.node, 'evm_revert', [ctx.snapshotId])) !== true)
				throw new Error('evm_revert did not revert');
		},
	},
	{
		name: 'a transaction after the revert',
		async run(ctx) {
			await increment(ctx);
		},
	},
	{
		name: 'state cheats after the head, with no block after them',
		async run(ctx) {
			await rpc(ctx.node, 'anvil_setStorageAt', [
				ctx.counter!,
				'0x0',
				'0x' + (5).toString(16).padStart(64, '0'),
			]);
			await rpc(ctx.node, 'hardhat_setBalance', [FEED, '0x99']);
		},
	},
];

/** Run every step of `steps` on `ctx`, calling `after` after each. */
export async function runScenario(
	ctx: ScenarioContext,
	after?: (step: ScenarioStep, index: number) => Promise<void>,
	steps: ScenarioStep[] = SCENARIO,
): Promise<void> {
	for (let i = 0; i < steps.length; i++) {
		await steps[i].run(ctx);
		if (after) await after(steps[i], i);
	}
}

/**
 * EVERYTHING A CONSUMER CAN READ, as one value: every block with its full
 * transactions (hash, parent, timestamp, miner, mixHash, bloom, state root),
 * every receipt and transaction by hash, `eth_getLogs` from block 0, the whole
 * `dumpState` (state, blocks, receipts, transactions, the stateHistory undo
 * log), point reads at every block in the history window for every account the
 * dump holds, and the state root when the node computes one.
 */
export async function fingerprint(
	node: SlimNode,
	opts: {historyBlocks?: number; computeStateRoot?: boolean} = {},
): Promise<Record<string, unknown>> {
	const head = Number(await rpc(node, 'eth_blockNumber'));
	const blocks: unknown[] = [];
	const receipts: unknown[] = [];
	const txs: unknown[] = [];
	for (let n = 0; n <= head; n++) {
		const b = await rpc(node, 'eth_getBlockByNumber', [
			'0x' + n.toString(16),
			true,
		]);
		blocks.push(b);
		for (const t of b.transactions) {
			receipts.push(await rpc(node, 'eth_getTransactionReceipt', [t.hash]));
			txs.push(await rpc(node, 'eth_getTransactionByHash', [t.hash]));
		}
	}
	const logs = await rpc(node, 'eth_getLogs', [
		{fromBlock: '0x0', toBlock: 'latest'},
	]);
	const dump = await node.dumpState();
	const history: Record<string, unknown> = {};
	const window = opts.historyBlocks ?? 0;
	for (let k = Math.max(0, head - window); k < head; k++) {
		const at = '0x' + k.toString(16);
		for (const addr of Object.keys(dump.accounts)) {
			history[`${k}:${addr}`] = [
				await rpc(node, 'eth_getBalance', [addr, at]),
				await rpc(node, 'eth_getTransactionCount', [addr, at]),
				await rpc(node, 'eth_getCode', [addr, at]),
				await rpc(node, 'eth_getStorageAt', [addr, '0x0', at]),
			];
		}
	}
	return {
		head,
		blocks,
		receipts,
		txs,
		logs,
		dump,
		history,
		root: opts.computeStateRoot ? await node.getStateRoot() : null,
	};
}

/**
 * A value with every object's keys sorted: its CONTENT. For comparing chains
 * across ENGINES only, where a stateHistory record's keys come out in the
 * order each engine writes them (revm commits in its own order), though not
 * one value differs. On one engine the comparison stays byte for byte.
 */
export function canonical<T>(v: T): T {
	if (Array.isArray(v)) return v.map(canonical) as T;
	if (v === null || typeof v !== 'object' || v instanceof Uint8Array) return v;
	const out: Record<string, unknown> = {};
	for (const k of Object.keys(v).sort())
		out[k] = canonical((v as Record<string, unknown>)[k]);
	return out as T;
}

const bigintSafe = (_k: string, v: unknown) =>
	typeof v === 'bigint' ? `${v}n` : v instanceof Uint8Array ? Array.from(v) : v;

/** `undefined` when equal, else the path of the first difference. */
export function firstDifference(
	a: unknown,
	b: unknown,
	path = '$',
): string | undefined {
	if (JSON.stringify(a, bigintSafe) === JSON.stringify(b, bigintSafe))
		return undefined;
	if (
		a !== null &&
		b !== null &&
		typeof a === 'object' &&
		typeof b === 'object'
	) {
		const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
		for (const k of keys) {
			const d = firstDifference((a as any)[k], (b as any)[k], `${path}.${k}`);
			if (d !== undefined) return d;
		}
	}
	const show = (v: unknown) =>
		(JSON.stringify(v, bigintSafe) ?? String(v)).slice(0, 160);
	return `${path}: ${show(a)} vs ${show(b)}`;
}

/** A promise that never settles: what a call into a dead tab returns. */
const never = <T>() => new Promise<T>(() => {});

/** Where the memory adapter is told to die, and how much of the call lands. */
export type Crash =
	| {at: 'append'; keep: number}
	| {at: 'compact'}
	| {at: 'truncate'};

/**
 * AN IN-MEMORY LOG ADAPTER, from the contract in `src/types.ts` alone, with
 * every failure a tab can have on demand:
 *   - `crash`: at the next call of that kind, apply only part of it (the first
 *     `keep` records of an append; nothing of a base dump; the base dump of a
 *     base dump but not its truncation) and DIE: that call and every later one
 *     never settle, as calls into a closed tab do;
 *   - `die()`: die now, between calls;
 *   - `failNextAppend`: reject the next append with nothing applied, as a full
 *     disk does, and keep working;
 *   - `appendGate` / `compactGate`: hold the next call of that kind until the
 *     gate opens, to observe what the node does meanwhile.
 * The durable state is cloned in and out (`structuredClone`, as IndexedDB
 * clones), and `fork()` is a fresh adapter over a copy of it: what a new tab
 * would find.
 */
export class MemoryLog implements LogPersistenceAdapter {
	base: SerializedState | null = null;
	covers: number | undefined;
	records: PersistedLogRecord[] = [];
	dead = false;
	crash: Crash | undefined;
	failNextAppend = false;
	/** Reject this many compactions, nothing applied, then work again. */
	failCompactions = 0;
	appendGate: Promise<void> | undefined;
	compactGate: Promise<void> | undefined;
	/** Every call, in order, with what it carried. */
	calls: string[] = [];
	compactEvery?: number;
	compactWhenIdle?: {afterMs: number; minRecords: number} | false;

	constructor(
		policy: {
			compactEvery?: number;
			compactWhenIdle?: {afterMs: number; minRecords: number} | false;
		} = {},
	) {
		this.compactEvery = policy.compactEvery;
		this.compactWhenIdle = policy.compactWhenIdle ?? false;
	}

	die(): void {
		this.dead = true;
	}

	async loadLog(): Promise<PersistedLog | null> {
		if (this.dead) return never();
		this.calls.push('load');
		if (this.base === null && this.records.length === 0) return null;
		return structuredClone({
			base: this.base,
			...(this.covers === undefined ? {} : {covers: this.covers}),
			records: this.records,
		});
	}

	async appendLog(records: readonly PersistedLogRecord[]): Promise<void> {
		// Recorded even when dead, so a test sees what the node TRIED after the
		// tab died.
		this.calls.push(
			`append ${records.map((r) => r.seq).join(',')}${this.dead ? ' (dead)' : ''}`,
		);
		if (this.dead) return never();
		const gate = this.appendGate;
		this.appendGate = undefined;
		if (gate) await gate;
		if (this.dead) return never();
		if (this.failNextAppend) {
			this.failNextAppend = false;
			throw new Error('QuotaExceededError (simulated)');
		}
		if (this.crash?.at === 'append') {
			this.records.push(...structuredClone(records.slice(0, this.crash.keep)));
			this.dead = true;
			return never();
		}
		this.records.push(...structuredClone(records as PersistedLogRecord[]));
	}

	async compactLog(state: SerializedState, covers: number): Promise<void> {
		this.calls.push(`compact ${covers}${this.dead ? ' (dead)' : ''}`);
		if (this.dead) return never();
		if (this.failCompactions > 0) {
			this.failCompactions--;
			this.calls.push('compact failed');
			throw new Error('QuotaExceededError (simulated)');
		}
		const gate = this.compactGate;
		this.compactGate = undefined;
		if (gate) await gate;
		if (this.dead) return never();
		if (this.crash?.at === 'compact') {
			this.dead = true;
			return never();
		}
		this.base = structuredClone(state);
		this.covers = covers;
		if (this.crash?.at === 'truncate') {
			this.dead = true;
			return never();
		}
		this.records = this.records.filter((r) => r.seq > covers);
	}

	/** A fresh adapter over a copy of what is durable: a new tab's view. */
	fork(policy?: ConstructorParameters<typeof MemoryLog>[0]): MemoryLog {
		const f = new MemoryLog(policy ?? {compactEvery: this.compactEvery});
		f.base = structuredClone(this.base);
		f.covers = this.covers;
		f.records = structuredClone(this.records);
		return f;
	}

	/** The durable state, for "nothing was written" comparisons. */
	durable(): string {
		return JSON.stringify(
			{base: this.base, covers: this.covers, records: this.records},
			bigintSafe,
		);
	}
}

/** Resolve after `ms` milliseconds. */
export const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Settle the microtask queue a few times (enough for a job to start). */
export async function ticks(n = 50): Promise<void> {
	for (let i = 0; i < n; i++) await Promise.resolve();
}
