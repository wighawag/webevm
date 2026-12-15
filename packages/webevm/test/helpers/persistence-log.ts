/**
 * persistence-log.ts: THE PERSISTENCE LOG BATTERY (ADR 0019), in a real browser,
 * ENGINE-PARAMETERISED (the default engine through ./cut.ts, revm through
 * ./cut-revm.ts). Every check builds a chain on a node A, loads what A's adapter
 * holds into a fresh node B (what a reload does: a new node over the same
 * storage), and compares the two FINGERPRINTS (./persistence-log-scenario.ts):
 * blocks, receipts, transactions, logs, the whole dump, point reads across the
 * history window, the state root. A difference is reported as the path of the
 * first one, so `undefined` everywhere is the pass.
 *
 * What could break, and the check that would see it:
 *   - a kind of record lost or replayed wrong: `perStep` reloads after EVERY
 *     step of the scenario (tx blocks, creation, logs, a reverted tx, empty
 *     blocks from every mining path, every time cheat, every state cheat under
 *     its aliases, a trusted-sender tx, a revert, cheats after the head);
 *   - the whole log replayed from genesis, then the next block: `wholeReplay`;
 *   - roots: `computeStateRoot`; the real IndexedDB adapter, with its idle
 *     base dump and its default policy: `indexedDB`;
 *   - other mining configs and a `loadState`: `manualMining`,
 *     `intervalMining`, `loadState`;
 *   - a crash at each point a tab can die: `crashes`;
 *   - a log that cannot be replayed exactly is refused, and nothing is written:
 *     `refusals`;
 *   - what existed before the log keeps working: `legacy`;
 *   - one request at a time (ADR 0012) with an append or a base dump in flight:
 *     `concurrency`;
 *   - the base dump policy: `policy`.
 */
import {
	createNode,
	createIndexedDBPersistence,
	createMemoryPersistence,
	type NodeOptions,
	type PersistenceAdapter,
	type PersistedBlockRecord,
	type SerializedState,
	type SlimNode,
} from '../../src/index.js';
import type {EngineFactory} from './conformance.js';
import {
	MemoryLog,
	SCENARIO,
	account,
	firstDifference,
	fingerprint,
	runScenario,
	scenarioOptions,
	sleep,
	walletFor,
	type ScenarioContext,
} from './persistence-log-scenario.js';
import {encodeFunctionData, type Hex} from 'viem';
import {runMorePersistenceLogChecks} from './persistence-log-more.js';
import release0100Dump from '../fixtures/dump-0.10.0.json' with {type: 'json'};
import {counterAbi} from './counter.js';

export interface PersistenceLogParams {
	makeEngine?: EngineFactory;
	/** A prefix for this run's IndexedDB databases, one per engine. */
	db: string;
	/** Every `case` label of the node's request switch (the spec reads them from `src/node.ts`). */
	methods: string[];
}

const HISTORY = 16;

export async function runPersistenceLogChecks(p: PersistenceLogParams) {
	async function node(
		persistence: NodeOptions['persistence'],
		extra: NodeOptions = {},
	): Promise<SlimNode> {
		return createNode({
			...scenarioOptions(extra),
			persistence,
			...(p.makeEngine ? {engine: await p.makeEngine()} : {}),
		});
	}
	const fp = (n: SlimNode, computeStateRoot = false) =>
		fingerprint(n, {historyBlocks: HISTORY, computeStateRoot});

	/** Load `adapter` into a fresh node and diff it against `a`. */
	async function reloadDiff(
		a: SlimNode | Record<string, unknown>,
		adapter: NodeOptions['persistence'],
		extra: NodeOptions = {},
	): Promise<string | undefined> {
		// A node created without stateHistory serves no past block: no point reads.
		const history =
			'stateHistory' in extra && !extra.stateHistory ? 0 : HISTORY;
		const at = (n: SlimNode) =>
			fingerprint(n, {
				historyBlocks: history,
				computeStateRoot: !!extra.computeStateRoot,
			});
		const want = 'request' in a ? await at(a as SlimNode) : a;
		const b = await node(adapter, extra);
		try {
			return firstDifference(want, await at(b));
		} finally {
			await b.dispose();
		}
	}

	async function refusal(promise: Promise<unknown>): Promise<string> {
		try {
			const n = (await promise) as SlimNode;
			if (typeof n?.dispose === 'function') await n.dispose();
			return 'DID NOT REFUSE';
		} catch (e) {
			return String((e as Error)?.message ?? e);
		}
	}

	const probe = await node(undefined);
	const engineId = probe.engine.id;
	await probe.dispose();

	// ---- perStep: a reload after every step ----
	const perStep: {name: string; diff: string | undefined}[] = [];
	{
		const mem = new MemoryLog({compactEvery: 4});
		const a = await node(mem);
		const ctx: ScenarioContext = {node: a, wallet: walletFor(a)};
		await runScenario(ctx, async (step) => {
			perStep.push({name: step.name, diff: await reloadDiff(a, mem.fork())});
		});
		await a.dispose();
	}

	// ---- wholeReplay: every record replayed onto the genesis base dump ----
	let wholeReplay: Record<string, unknown>;
	{
		const mem = new MemoryLog({compactEvery: 1_000_000});
		const a = await node(mem);
		const ctx: ScenarioContext = {node: a, wallet: walletFor(a)};
		// Without the revert, whose base dump would truncate the log.
		await runScenario(
			ctx,
			undefined,
			SCENARIO.filter((s) => !s.name.startsWith('evm_snapshot')),
		);
		const records = mem.records.length;
		const compactions = mem.calls.filter((c) => c.startsWith('compact'));
		const b = await node(mem.fork());
		const diff = firstDifference(await fp(a), await fp(b));
		// THE NEXT BLOCK, mined on both from the same raw transaction at the same
		// timestamp, must come out the same: the replayed head is a parent the
		// next block can name.
		const raw = await signedIncrement(a, ctx.counter!);
		const next: unknown[] = [];
		for (const n of [a, b]) {
			const head = await n.request({
				method: 'eth_getBlockByNumber',
				params: ['latest', false],
			});
			await n.request({
				method: 'evm_setNextBlockTimestamp',
				params: [Number(BigInt((head as any).timestamp)) + 10],
			});
			const r = await n.request({
				method: 'eth_sendRawTransactionSync',
				params: [raw],
			});
			next.push([
				r,
				await n.request({
					method: 'eth_getBlockByNumber',
					params: ['latest', true],
				}),
			]);
		}
		wholeReplay = {
			records,
			compactions,
			diff,
			nextBlockDiff: firstDifference(next[0], next[1]),
		};
		await a.dispose();
		await b.dispose();
	}

	// ---- computeStateRoot: roots on both sides ----
	let computeStateRootDiff: string | undefined;
	{
		const mem = new MemoryLog({compactEvery: 3});
		const a = await node(mem, {computeStateRoot: true});
		await runScenario({node: a, wallet: walletFor(a)});
		computeStateRootDiff = await reloadDiff(a, mem.fork(), {
			computeStateRoot: true,
		});
		await a.dispose();
	}

	// ---- indexedDB: the real adapter, idle base dump, then default policy ----
	let indexedDB: Record<string, unknown>;
	{
		const db = `${p.db}-scenario`;
		const idle = createIndexedDBPersistence({
			db,
			compactWhenIdle: {afterMs: 30, minRecords: 4},
		});
		await idle.clear();
		const a = await node(idle);
		await runScenario({node: a, wallet: walletFor(a)});
		await sleep(300);
		const afterIdle = await idle.loadLog();
		const idleDiff = await reloadDiff(a, createIndexedDBPersistence({db}));
		await a.dispose();

		const db2 = `${p.db}-scenario-default`;
		const plain = createIndexedDBPersistence({db: db2});
		await plain.clear();
		const a2 = await node(plain);
		await runScenario({node: a2, wallet: walletFor(a2)});
		const defaultDiff = await reloadDiff(
			a2,
			createIndexedDBPersistence({db: db2}),
		);
		const loaded = await plain.loadLog();
		await a2.dispose();
		indexedDB = {
			idleDiff,
			idleCovers: afterIdle?.covers,
			idleRecordsLeft: afterIdle?.records.length,
			defaultDiff,
			defaultRecords: loaded?.records.length,
		};
	}

	// ---- manualMining: three transactions in one block, one left pending ----
	let manualMining: Record<string, unknown>;
	{
		const mem = new MemoryLog();
		const a = await node(mem, {miningConfig: {type: 'manual'}});
		const w = walletFor(a);
		for (let i = 0; i < 3; i++)
			await w.sendTransaction({
				account,
				chain: w.chain,
				to: '0x000000000000000000000000000000000000beef',
				value: BigInt(i + 1),
			});
		await a.mine();
		await w.sendTransaction({
			account,
			chain: w.chain,
			to: '0x000000000000000000000000000000000000beef',
			value: 9n,
		});
		const head = (await a.request({
			method: 'eth_getBlockByNumber',
			params: ['latest', false],
		})) as any;
		manualMining = {
			txsInBlock: head.transactions.length,
			diff: await reloadDiff(a, mem.fork()),
		};
		await a.dispose();
	}

	// ---- intervalMining: blocks the timer mines are logged too ----
	let intervalMining: Record<string, unknown>;
	{
		const mem = new MemoryLog();
		const a = await node(mem, {
			miningConfig: {type: 'interval', intervalMs: 40},
		});
		const w = walletFor(a);
		for (let i = 0; i < 2; i++)
			await w.sendTransaction({
				account,
				chain: w.chain,
				to: '0x000000000000000000000000000000000000beef',
				value: BigInt(i + 1),
			});
		await sleep(300);
		await a.dispose();
		// Drain whatever the timer queued before `dispose` stopped it.
		await a.request({method: 'eth_blockNumber', params: []});
		intervalMining = {
			blocks: Number(await a.request({method: 'eth_blockNumber', params: []})),
			diff: await reloadDiff(a, mem.fork()),
		};
	}

	// ---- loadState: the loaded chain becomes the base dump ----
	let loadState: Record<string, unknown>;
	{
		const other = await node(undefined);
		await runScenario(
			{node: other, wallet: walletFor(other)},
			undefined,
			SCENARIO.slice(0, 3),
		);
		const dump = await other.dumpState();
		await other.dispose();
		const mem = new MemoryLog();
		const a = await node(mem);
		await runScenario(
			{node: a, wallet: walletFor(a)},
			undefined,
			SCENARIO.slice(0, 2),
		);
		const before = mem.calls.length;
		await a.loadState(dump);
		const callsOfLoad = mem.calls.slice(before);
		await walletFor(a).sendTransaction({
			account,
			chain: walletFor(a).chain,
			to: '0x000000000000000000000000000000000000beef',
			value: 3n,
		});
		loadState = {callsOfLoad, diff: await reloadDiff(a, mem.fork())};
		await a.dispose();
	}

	// ---- readLeak: a READ must not change what a later block does ----
	// A read used to leave the default EVM's touched set behind, and the next
	// transaction deleted an empty account the read had only called (EIP-161
	// cleanup), which a replay, running no reads, does not: the reloaded state
	// and root differed. Each read method, on both engines; the whole class is
	// `read-purity.spec.ts`'s.
	const readLeak: Record<string, unknown> = {};
	{
		const EMPTY = '0x00000000000000000000000000000000000e3e3e';
		const extra: NodeOptions = {
			computeStateRoot: true,
			initialState: {[EMPTY]: {balance: 0n, nonce: 0n}},
		};
		const req = {from: account.address, to: EMPTY, value: '0x0'};
		for (const [method, params] of [
			['eth_call', [req, 'latest']],
			['eth_estimateGas', [req, 'latest']],
			['eth_fillTransaction', [req]],
		] as const) {
			const mem = new MemoryLog();
			const a = await node(mem, extra);
			await a.request({method, params: [...params]});
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signedTransfer(0, 1n)],
			});
			const dump = await a.dumpState();
			readLeak[method] = {
				emptyAccountKept: EMPTY in dump.accounts,
				diff: await reloadDiff(a, mem.fork(), extra),
			};
			await a.dispose();
		}
	}

	const crashes = await runCrashChecks(node, fp, reloadDiff);
	const refusals = await runRefusalChecks(node, refusal);
	const legacy = await runLegacyChecks(node, fp, reloadDiff, refusal, p.db);
	const concurrency = await runConcurrencyChecks(node, reloadDiff);
	const policy = await runPolicyChecks(node, reloadDiff);
	const more = await runMorePersistenceLogChecks(
		node,
		reloadDiff,
		p.methods,
		p.db,
	);

	return {
		engineId,
		perStep,
		wholeReplay,
		computeStateRootDiff,
		indexedDB,
		manualMining,
		intervalMining,
		loadState,
		readLeak,
		crashes,
		refusals,
		legacy,
		concurrency,
		policy,
		more,
	};
}

type NodeFactory = (
	persistence: NodeOptions['persistence'],
	extra?: NodeOptions,
) => Promise<SlimNode>;
type Fingerprinter = (
	n: SlimNode,
	computeStateRoot?: boolean,
) => Promise<Record<string, unknown>>;
type ReloadDiff = (
	a: SlimNode | Record<string, unknown>,
	adapter: NodeOptions['persistence'],
	extra?: NodeOptions,
) => Promise<string | undefined>;

/** A signed `increment()` from `account`, at its next nonce on `n`. */
async function signedIncrement(n: SlimNode, counter: Hex): Promise<Hex> {
	const w = walletFor(n);
	const req = await w.prepareTransactionRequest({
		account,
		chain: w.chain,
		to: counter,
		data: encodeFunctionData({abi: counterAbi, functionName: 'increment'}),
		gas: 100_000n,
	});
	return w.signTransaction(req as any);
}

async function signedTransfer(nonce: number, value: bigint): Promise<Hex> {
	return account.signTransaction({
		chainId: 31337,
		type: 'eip1559',
		nonce,
		to: '0x000000000000000000000000000000000000beef',
		value,
		gas: 21_000n,
		maxFeePerGas: 3_000_000_000n,
		maxPriorityFeePerGas: 1_000_000_000n,
	});
}

/** Run `promise` without awaiting it, recording whether it ever settled. */
function track<T>(promise: Promise<T>) {
	const t = {
		settled: false,
		value: undefined as T | undefined,
		error: undefined as unknown,
	};
	promise.then(
		(v) => {
			t.settled = true;
			t.value = v;
		},
		(e) => {
			t.settled = true;
			t.error = e;
		},
	);
	return t;
}

/**
 * A CRASH AT EVERY POINT: the adapter dies (every later call hangs, as calls
 * into a closed tab do) at that point, and a fresh node loads what is durable.
 * The answer must be the chain as of the last request that RESOLVED (the
 * resolution is the durability promise), never a different one.
 */
async function runCrashChecks(
	node: NodeFactory,
	fp: Fingerprinter,
	reloadDiff: ReloadDiff,
) {
	const prefix = SCENARIO.slice(0, 4);
	async function setUp(
		policy: ConstructorParameters<typeof MemoryLog>[0] = {},
	) {
		const mem = new MemoryLog(policy);
		const a = await node(mem);
		const ctx: ScenarioContext = {node: a, wallet: walletFor(a)};
		await runScenario(ctx, undefined, prefix);
		return {mem, a, ctx};
	}

	// Mid-append: the block's record never lands; the request never resolves.
	const midAppend = await (async () => {
		const {mem, a, ctx} = await setUp();
		const before = await fp(a);
		mem.crash = {at: 'append', keep: 0};
		const t = track(
			a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signedIncrement(a, ctx.counter!)],
			}),
		);
		await sleep(50);
		return {resolved: t.settled, diff: await reloadDiff(before, mem.fork())};
	})();

	// A cheat's record lost mid-append: the reload lacks the cheat.
	const midAppendCheat = await (async () => {
		const {mem, a} = await setUp();
		const before = await fp(a);
		mem.crash = {at: 'append', keep: 0};
		const t = track(
			a.request({
				method: 'evm_setBalance',
				params: ['0x00000000000000000000000000000000000000aa', '0x77'],
			}),
		);
		await sleep(50);
		return {resolved: t.settled, diff: await reloadDiff(before, mem.fork())};
	})();

	// A SUFFIX of a batch lost: `anvil_mine` of 4 blocks, 2 records land. The
	// reload is the chain with those 2, a valid prefix of what A mined.
	const suffix = await (async () => {
		const {mem, a} = await setUp();
		const before = await fp(a);
		mem.crash = {at: 'append', keep: 2};
		const t = track(a.request({method: 'anvil_mine', params: ['0x4']}));
		await sleep(50);
		const kept = mem.records.slice(-2) as PersistedBlockRecord[];
		const b = await node(mem.fork());
		const after = await fp(b);
		const blocks = after.blocks as any[];
		// ...and the reloaded node mines on from there.
		await b.mine();
		const next = (await b.request({
			method: 'eth_getBlockByNumber',
			params: ['latest', false],
		})) as any;
		await b.dispose();
		return {
			resolved: t.settled,
			batch: mem.calls.filter((c) => c.startsWith('append')).pop(),
			headGrewBy: (after.head as number) - (before.head as number),
			prefixDiff: firstDifference(
				before.blocks,
				blocks.slice(0, (before.head as number) + 1),
			),
			keptHashesMatch:
				blocks[blocks.length - 2]?.hash === kept[0]?.hash &&
				blocks[blocks.length - 1]?.hash === kept[1]?.hash,
			nextParentIsHead: next.parentHash === blocks[blocks.length - 1]?.hash,
		};
	})();

	// After the append, before the base dump the policy queued: the tab dies the
	// moment the append lands.
	const beforeCompaction = await (async () => {
		// The prefix leaves 6 records, so the next one crosses the policy.
		const {mem, a, ctx} = await setUp({compactEvery: 7});
		const recordsBefore = mem.records.length;
		const realAppend = mem.appendLog.bind(mem);
		mem.appendLog = async (records) => {
			await realAppend(records);
			mem.die();
		};
		await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signedIncrement(a, ctx.counter!)],
		});
		await sleep(50);
		return {
			recordsBefore,
			compactCalls: mem.calls.filter((c) => c.startsWith('compact')),
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	// Mid-base: the base dump never lands (old base dump + the whole log).
	const midCompaction = await (async () => {
		const {mem, a, ctx} = await setUp({compactEvery: 7});
		mem.crash = {at: 'compact'};
		await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signedIncrement(a, ctx.counter!)],
		});
		await sleep(50);
		return {dead: mem.dead, diff: await reloadDiff(a, mem.fork())};
	})();

	// After the base dump, before the truncation: covered records are skipped.
	const beforeTruncate = await (async () => {
		const {mem, a, ctx} = await setUp({compactEvery: 7});
		mem.crash = {at: 'truncate'};
		await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signedIncrement(a, ctx.counter!)],
		});
		await sleep(50);
		return {
			dead: mem.dead,
			coveredRecordsLeft: mem.records.filter((r) => r.seq <= (mem.covers ?? 0))
				.length,
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	// A base dump that REPLACES the chain (a revert) dies: the revert never
	// resolved, so the reload is the chain before it.
	const replacingCompaction = await (async () => {
		const {mem, a, ctx} = await setUp();
		const id = await a.request({method: 'evm_snapshot', params: []});
		await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signedIncrement(a, ctx.counter!)],
		});
		const before = await fp(a);
		mem.crash = {at: 'compact'};
		const t = track(a.request({method: 'evm_revert', params: [id]}));
		await sleep(50);
		return {resolved: t.settled, diff: await reloadDiff(before, mem.fork())};
	})();

	// An append REJECTED (a full disk) with the tab alive: the request fails,
	// the node goes on, and the next request (a read) writes a base dump before
	// it resolves, so nothing the node serves is missing from storage.
	const appendRejected = await (async () => {
		const {mem, a, ctx} = await setUp();
		mem.failNextAppend = true;
		let error = 'DID NOT REJECT';
		try {
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signedIncrement(a, ctx.counter!)],
			});
		} catch (e) {
			error = String((e as Error)?.message ?? e);
		}
		const callsBefore = mem.calls.length;
		const head = await a.request({method: 'eth_blockNumber', params: []});
		return {
			error,
			callsOfNextRead: mem.calls.slice(callsBefore),
			head,
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	return {
		midAppend,
		midAppendCheat,
		suffix,
		beforeCompaction,
		midCompaction,
		beforeTruncate,
		replacingCompaction,
		appendRejected,
	};
}

/**
 * A LOG THAT CANNOT BE REPLAYED EXACTLY IS REFUSED: each tamper stands for a
 * way the saved chain and the replayed one could differ (a wrong timestamp, a
 * wrong sender, a different execution, a missing record, a format this
 * version does not read). Each must fail `createNode` with the refusal, and
 * leave the store as it was.
 */
async function runRefusalChecks(
	node: NodeFactory,
	refusal: (p: Promise<unknown>) => Promise<string>,
) {
	const mem = new MemoryLog({compactEvery: 1_000_000});
	const a = await node(mem);
	await runScenario({node: a, wallet: walletFor(a)}, undefined, [
		...SCENARIO.slice(0, 4),
		SCENARIO.find((s) => s.name.startsWith('evm_setBalance'))!,
		SCENARIO.find((s) => s.name.startsWith('a transaction reading'))!,
	]);
	await a.dispose();
	const blocks = () =>
		mem.records.filter((r) => r.kind === 'block') as PersistedBlockRecord[];
	const withTx = blocks().filter((r) => r.transactions.length > 0);

	async function tampered(
		edit: (f: MemoryLog) => void,
		extra: NodeOptions = {},
	) {
		const f = mem.fork();
		edit(f);
		const before = f.durable();
		const message = await refusal(node(f, extra));
		return {message, untouched: f.durable() === before};
	}
	const recordOf = (f: MemoryLog, seq: number) =>
		f.records.find((r) => r.seq === seq) as PersistedBlockRecord;

	const target = withTx[2];
	const out: Record<string, {message: string; untouched: boolean}> = {
		timestamp: await tampered((f) => {
			const r = recordOf(f, target.seq);
			r.timestamp = '0x' + (BigInt(r.timestamp) + 1n).toString(16);
		}),
		parentHash: await tampered((f) => {
			recordOf(f, target.seq).parentHash = '0x' + '11'.repeat(32);
		}),
		outcome: await tampered((f) => {
			recordOf(f, target.seq).outcome = '0x' + '00'.repeat(32);
		}),
		sender: await tampered((f) => {
			recordOf(f, target.seq).transactions[0].sender =
				'0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
		}),
		droppedTransaction: await tampered((f) => {
			// The header carries no transactions root, so the HASH would not see
			// this; the receipts digest does.
			recordOf(f, target.seq).transactions = [];
		}),
		rawBytes: await tampered((f) => {
			const r = recordOf(f, target.seq);
			const raw = new Uint8Array(r.transactions[0].raw);
			raw[raw.length - 40] ^= 1;
			r.transactions[0].raw = raw;
		}),
		format: await tampered((f) => {
			(recordOf(f, target.seq) as any).format = 2;
		}),
		gap: await tampered((f) => {
			f.records.splice(3, 1);
		}),
		noBaseDump: await tampered((f) => {
			f.base = null;
			f.covers = undefined;
		}),
		unknownCheat: await tampered((f) => {
			const c = f.records.find((r) => r.kind === 'cheat') as any;
			c.method = 'evm_setAutomine';
		}),
	};

	// The state root, on a node that computes one.
	{
		const memRoot = new MemoryLog({compactEvery: 1_000_000});
		const r = await node(memRoot, {computeStateRoot: true});
		await runScenario(
			{node: r, wallet: walletFor(r)},
			undefined,
			SCENARIO.slice(0, 2),
		);
		await r.dispose();
		const f = memRoot.fork();
		const last = f.records
			.filter((x) => x.kind === 'block')
			.pop() as PersistedBlockRecord;
		last.stateRoot = '0x' + '22'.repeat(32);
		const before = f.durable();
		out.stateRoot = {
			message: await refusal(node(f, {computeStateRoot: true})),
			untouched: f.durable() === before,
		};
	}

	// The untampered log still loads (the control: refusals are not blanket).
	const control = await node(mem.fork());
	const controlHead = await control.request({
		method: 'eth_blockNumber',
		params: [],
	});
	await control.dispose();
	return {...out, controlHead, recordedBlocks: blocks().length};
}

/**
 * WHAT EXISTED BEFORE THE LOG: a chain saved by the current release, an
 * adapter a consumer wrote for `load` / `save`, the in-memory adapter, the
 * IndexedDB adapter's own `save` (a consumer resets with it), its `load`, and
 * the chain-id and hardfork rules.
 */
async function runLegacyChecks(
	node: NodeFactory,
	fp: Fingerprinter,
	reloadDiff: ReloadDiff,
	refusal: (p: Promise<unknown>) => Promise<string>,
	dbPrefix: string,
) {
	const steps = SCENARIO.slice(0, 6);

	// A chain webevm 0.10.0 WROTE (../fixtures/dump-0.10.0.json, captured by
	// running that release's source), put into IndexedDB with 0.10.0's exact
	// calls: database version 1, store 'state', key 'node-state', untagged. It
	// must load through the log adapter as the whole-dump path loads it, carry on
	// as a log, and reload. Both nodes are given no genesis balances, since a log
	// load starts from the saved state alone and the whole-dump load merges.
	const currentRelease = await (async () => {
		const db = `${dbPrefix}-legacy-record`;
		const fixture = release0100Dump as unknown as SerializedState;
		const none: NodeOptions = {initialBalances: {}};
		await deleteDb(db);
		await putLikeTheRelease(db, fixture);
		const reference = await node(createMemoryPersistence(fixture), none);
		const loadedDiff = await reloadDiff(
			reference,
			createIndexedDBPersistence({db}),
			none,
		);
		// That load only read, so the store is exactly what 0.10.0 wrote: the
		// same untagged record, no log record beside it...
		const untouchedByReader =
			JSON.stringify(await getRaw(db)) === JSON.stringify(fixture) &&
			(await createIndexedDBPersistence({db}).loadLog())?.records.length === 0;
		// ...and it loads again, the same chain.
		const reloadedDiff = await reloadDiff(
			reference,
			createIndexedDBPersistence({db}),
			none,
		);
		await reference.dispose();
		const b = await node(createIndexedDBPersistence({db}), none);
		const roundTrip = firstDifference(fixture, await b.dumpState());
		const w = walletFor(b);
		await w.sendTransaction({
			account,
			chain: w.chain,
			to: '0x000000000000000000000000000000000000beef',
			value: 11n,
		});
		const continuedDiff = await reloadDiff(
			b,
			createIndexedDBPersistence({db}),
			none,
		);
		await b.dispose();
		const stored = await getRaw(db);
		return {
			fixtureBlocks: fixture.blocks.length,
			loadedDiff,
			untouchedByReader,
			reloadedDiff,
			roundTrip,
			continuedDiff,
			retagged: (stored as any)?.log?.covers !== undefined,
		};
	})();

	// An adapter a consumer wrote for the `load` / `save` interface.
	const consumerAdapter = await (async () => {
		let saved: SerializedState | null = null;
		let saves = 0;
		const adapter: PersistenceAdapter = {
			async load() {
				return saved && structuredClone(saved);
			},
			async save(state) {
				saves++;
				saved = structuredClone(state);
			},
		};
		const a = await node(adapter);
		await runScenario({node: a, wallet: walletFor(a)}, undefined, steps);
		const head = Number(
			await a.request({method: 'eth_blockNumber', params: []}),
		);
		const diff = await reloadDiff(a, adapter);
		await a.dispose();
		return {saves, head, diff};
	})();

	const memoryPersistence = await (async () => {
		const adapter = createMemoryPersistence();
		const a = await node(adapter);
		await runScenario({node: a, wallet: walletFor(a)}, undefined, steps);
		const diff = await reloadDiff(a, adapter);
		await a.dispose();
		return {diff};
	})();

	// The IndexedDB adapter's own `save`, as a consumer resets a chain with it
	// (a node told there is nothing saved, saving through the adapter), then
	// loaded by the log.
	const saveThenLog = await (async () => {
		const db = `${dbPrefix}-save-then-log`;
		const adapter = createIndexedDBPersistence({db});
		await adapter.clear();
		const fresh = await node({
			load: async () => null,
			save: (s) => adapter.save(s),
		});
		await runScenario(
			{node: fresh, wallet: walletFor(fresh)},
			undefined,
			steps,
		);
		const diff = await reloadDiff(fresh, createIndexedDBPersistence({db}));
		const wholeLoad = firstDifference(
			await fresh.dumpState(),
			await adapter.load(),
		);
		await fresh.dispose();
		return {diff, wholeLoad};
	})();

	// `load()` on a chain that has a log tail refuses; once saved whole, reads.
	const loadMethod = await (async () => {
		const db = `${dbPrefix}-load-method`;
		const adapter = createIndexedDBPersistence({db});
		await adapter.clear();
		const a = await node(adapter);
		await runScenario(
			{node: a, wallet: walletFor(a)},
			undefined,
			steps.slice(0, 2),
		);
		const withTail = await refusal(adapter.load() as any);
		const dump = await a.dumpState();
		await adapter.save(dump);
		const wholeDiff = firstDifference(dump, await adapter.load());
		await a.dispose();
		return {withTail, wholeDiff};
	})();

	// Another chain id's base: a fresh genesis, as the whole-dump path does.
	// Opening it to read leaves it as it was (a node of that chain still
	// restores it); the first change writes this chain's genesis in its place.
	const chainIdMismatch = await (async () => {
		const mem = new MemoryLog();
		const a = await node(mem);
		await runScenario(
			{node: a, wallet: walletFor(a)},
			undefined,
			steps.slice(0, 2),
		);
		await a.dispose();
		const saved = mem.durable();
		const otherChainSeq = mem.records[mem.records.length - 1]?.seq;
		const reader = await node(mem, {chainId: 1337});
		const head = await reader.request({method: 'eth_blockNumber', params: []});
		await reader.dispose();
		const untouchedByReader = mem.durable() === saved;
		const original = await reloadDiff(a, mem.fork());
		const b = await node(mem, {chainId: 1337});
		await b.mine();
		const diff = await reloadDiff(b, mem.fork(), {chainId: 1337});
		await b.dispose();
		return {
			head,
			untouchedByReader,
			original,
			baseChainId: mem.base?.chainId,
			coversOtherChain: mem.covers === otherChainSeq,
			records: mem.records.map((r) => r.kind),
			diff,
		};
	})();

	// Another hardfork: refused naming the option, the store untouched.
	const hardforkMismatch = await (async () => {
		const mem = new MemoryLog();
		const a = await node(mem);
		await runScenario(
			{node: a, wallet: walletFor(a)},
			undefined,
			steps.slice(0, 2),
		);
		await a.dispose();
		const before = mem.durable();
		const message = await refusal(node(mem, {hardfork: 'cancun'}));
		return {message, untouched: mem.durable() === before};
	})();

	return {
		currentRelease,
		consumerAdapter,
		memoryPersistence,
		saveThenLog,
		loadMethod,
		chainIdMismatch,
		hardforkMismatch,
	};
}

/**
 * ONE REQUEST AT A TIME, WITH PERSISTENCE IN FLIGHT (ADR 0012): requests made
 * while an append is held wait for it, in order; requests made while a
 * base dump is being WRITTEN do not wait for the write (it is off the request
 * path), and land after it in the log.
 */
async function runConcurrencyChecks(node: NodeFactory, reloadDiff: ReloadDiff) {
	const duringAppend = await (async () => {
		const mem = new MemoryLog();
		const a = await node(mem);
		const raw1 = await signedTransfer(0, 1n);
		const raw2 = await signedTransfer(1, 2n);
		let open!: () => void;
		mem.appendGate = new Promise<void>((r) => (open = r));
		const order: string[] = [];
		const t1 = a
			.request({method: 'eth_sendRawTransactionSync', params: [raw1]})
			.then((r: any) => {
				order.push('tx1');
				return r;
			});
		// Wait until the first request is inside its append.
		for (
			let i = 0;
			i < 100 && !mem.calls.some((c) => c.startsWith('append'));
			i++
		)
			await sleep(2);
		const t2 = a.request({method: 'eth_blockNumber', params: []}).then((r) => {
			order.push('read');
			return r;
		});
		const t3 = a
			.request({method: 'eth_sendRawTransactionSync', params: [raw2]})
			.then((r: any) => {
				order.push('tx2');
				return r;
			});
		await sleep(40);
		const settledWhileHeld = [...order];
		open();
		const [r1, head] = await Promise.all([t1, t2, t3]);
		return {
			settledWhileHeld,
			order,
			readSawTx1: head === (r1 as any).blockNumber,
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	const duringCompaction = await (async () => {
		const mem = new MemoryLog({compactEvery: 2});
		const a = await node(mem);
		let open!: () => void;
		for (let i = 0; i < 2; i++) {
			// Held from the second transaction on: the first writes the genesis
			// base dump the store is owed, before its record.
			if (i === 1) mem.compactGate = new Promise<void>((r) => (open = r));
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signedTransfer(i, 1n)],
			});
		}
		// The policy's base dump is now being written, and held.
		for (
			let i = 0;
			i < 100 &&
			!mem.calls.some((c) => c.startsWith('compact ') && c !== 'compact 0');
			i++
		)
			await sleep(2);
		const later: string[] = [];
		for (let i = 2; i < 5; i++) {
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signedTransfer(i, 1n)],
			});
			later.push(`tx${i}`);
		}
		const callsWhileHeld = [...mem.calls];
		open();
		await sleep(30);
		return {
			resolvedWhileHeld: later,
			callsWhileHeld,
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	return {duringAppend, duringCompaction};
}

/** THE BASE DUMP POLICY: by count, deferred over cheats, when idle, and off after `dispose`. */
async function runPolicyChecks(node: NodeFactory, reloadDiff: ReloadDiff) {
	const compactions = (m: MemoryLog) =>
		m.calls.filter((c) => c.startsWith('compact')).length;

	const byCount = await (async () => {
		const mem = new MemoryLog({compactEvery: 3});
		const a = await node(mem);
		for (let i = 0; i < 10; i++)
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signedTransfer(i, 1n)],
			});
		await sleep(20);
		return {
			compactions: compactions(mem),
			recordsLeft: mem.records.length,
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	// With cheats since the head, a policy compaction does NOT wait for the next
	// block (it could wait for ever): the base dump carries the head's history
	// record and the open record unfolded, so the reload still answers every read
	// below the head as the node does. The reload is checked right after the
	// cheats and again after the next block.
	const overCheats = await (async () => {
		const mem = new MemoryLog({compactEvery: 2});
		const a = await node(mem);
		await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signedTransfer(0, 1n)],
		});
		await sleep(20);
		const start = compactions(mem);
		for (let i = 0; i < 3; i++)
			await a.request({
				method: 'evm_setBalance',
				params: [
					'0x00000000000000000000000000000000000000aa',
					'0x' + (i + 1).toString(16),
				],
			});
		await sleep(20);
		const afterCheats = compactions(mem) - start;
		const diffAfterCheats = await reloadDiff(a, mem.fork());
		await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signedTransfer(1, 1n)],
		});
		await sleep(20);
		return {
			afterCheats,
			diffAfterCheats,
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	const whenIdle = await (async () => {
		const mem = new MemoryLog({
			compactEvery: 1_000_000,
			compactWhenIdle: {afterMs: 40, minRecords: 3},
		});
		const a = await node(mem);
		let nonce = 0;
		const send = async () =>
			a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signedTransfer(nonce++, 1n)],
			});
		// The first transaction writes the genesis base dump the store is owed.
		await send();
		const start = compactions(mem);
		await send();
		await sleep(150);
		const belowMin = compactions(mem) - start;
		await send();
		await sleep(150);
		const atMin = compactions(mem) - start;
		for (let i = 0; i < 3; i++) await send();
		await a.dispose();
		await sleep(150);
		const afterDispose = compactions(mem) - start - atMin;
		return {
			belowMin,
			atMin,
			afterDispose,
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	return {byCount, overCheats, whenIdle};
}

// ---- raw IndexedDB, as the release before the log used it ----

function deleteDb(name: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.deleteDatabase(name);
		req.onsuccess = () => resolve();
		req.onerror = () => reject(req.error);
		req.onblocked = () => resolve();
	});
}

/** `createIndexedDBPersistence().save(state)` of webevm 0.10.0, inlined. */
function putLikeTheRelease(
	name: string,
	state: SerializedState,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(name, 1);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains('state')) db.createObjectStore('state');
		};
		req.onerror = () => reject(req.error);
		req.onsuccess = () => {
			const db = req.result;
			const tx = db.transaction('state', 'readwrite');
			tx.objectStore('state').put(state, 'node-state');
			tx.oncomplete = () => {
				db.close();
				resolve();
			};
			tx.onerror = () => reject(tx.error);
		};
	});
}

function getRaw(name: string): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(name, 1);
		req.onerror = () => reject(req.error);
		req.onsuccess = () => {
			const db = req.result;
			const get = db
				.transaction('state', 'readonly')
				.objectStore('state')
				.get('node-state');
			get.onsuccess = () => {
				db.close();
				resolve(get.result);
			};
			get.onerror = () => reject(get.error);
		};
	});
}
