/**
 * persistence-cost.ts: WHAT SAVING COSTS (ADR 0019), in a real browser, on the
 * engine ./cut.ts or ./cut-revm.ts passes. Three nodes build the same chain
 * of `blocks` blocks, one transaction each, with persistence OFF, with the
 * LOG (the IndexedDB adapter's default), and with the WHOLE DUMP after every
 * block (the IndexedDB adapter with `log: false`, which is what every block
 * cost before the log). Each transaction carries 1 KB of calldata and emits it
 * as a log, so the dump grows by about 6.5 KB a block, the way a game's grows
 * by its receipts and transactions (spike 8 measured 90% of its dump there).
 *
 * Reported at each checkpoint: the latency of `eth_sendRawTransactionSync`
 * (median of the last 20 sends) for each mode, the log's own `appendLog` time,
 * the whole-dump `save` time, what a base dump costs (the dump and its write),
 * the dump's size; and what a RELOAD costs against the length of the log it
 * replays, over the same final chain.
 */
import {
	createNode,
	createIndexedDBPersistence,
	type LogPersistenceAdapter,
	type NodeOptions,
	type SlimNode,
} from '../../src/index.js';
import type {EngineFactory} from './conformance.js';
import {privateKeyToAccount} from 'viem/accounts';
import {getContractAddress, type Hex} from 'viem';

const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const account = privateKeyToAccount(PK);
/** Runtime: copy the calldata to memory, LOG0 it, stop. */
const EMITTER_INIT = '0x6a366000600037366000a00060005260' + '0b6015f3';
const CALLDATA = ('0x' + 'ab'.repeat(1024)) as Hex;

export interface PersistenceCostParams {
	makeEngine?: EngineFactory;
	db: string;
	blocks: number;
}

const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length === 0 ? 0 : s[Math.floor(s.length / 2)];
};
const round = (x: number) => Math.round(x * 100) / 100;

export async function runPersistenceCost(p: PersistenceCostParams) {
	const checkpoints = [100, 400, 1000, 2000].filter((c) => c <= p.blocks);
	if (!checkpoints.includes(p.blocks)) checkpoints.push(p.blocks);
	const options = async (persistence?: NodeOptions['persistence']) => ({
		chainId: 31337,
		initialBalances: {[account.address]: 10n ** 24n},
		persistence,
		...(p.makeEngine ? {engine: await p.makeEngine()} : {}),
	});

	/** One signed transaction per nonce, signed up front so signing is not timed. */
	const raws: Hex[] = [];
	raws.push(
		await account.signTransaction({
			chainId: 31337,
			type: 'eip1559',
			nonce: 0,
			data: EMITTER_INIT as Hex,
			gas: 200_000n,
			maxFeePerGas: 3_000_000_000n,
			maxPriorityFeePerGas: 1_000_000_000n,
		}),
	);
	const emitter = getContractAddress({from: account.address, nonce: 0n});
	for (let i = 1; i <= p.blocks; i++)
		raws.push(
			await account.signTransaction({
				chainId: 31337,
				type: 'eip1559',
				nonce: i,
				to: emitter,
				data: CALLDATA,
				gas: 200_000n,
				maxFeePerGas: 3_000_000_000n,
				maxPriorityFeePerGas: 1_000_000_000n,
			}),
		);

	async function drive(
		node: SlimNode,
		atCheckpoint?: (blocks: number) => Promise<void>,
	) {
		const latency: Record<number, number> = {};
		const window: number[] = [];
		await node.request({
			method: 'eth_sendRawTransactionSync',
			params: [raws[0]],
		});
		for (let i = 1; i <= p.blocks; i++) {
			const t0 = performance.now();
			await node.request({
				method: 'eth_sendRawTransactionSync',
				params: [raws[i]],
			});
			window.push(performance.now() - t0);
			if (window.length > 20) window.shift();
			if (checkpoints.includes(i)) {
				latency[i] = round(median(window));
				if (atCheckpoint) await atCheckpoint(i);
			}
		}
		return latency;
	}

	// ---- no persistence ----
	const none = await createNode(await options());
	const noneLatency = await drive(none);
	await none.dispose();

	// ---- the log ----
	const logDb = `${p.db}-log`;
	const idb = createIndexedDBPersistence({
		db: logDb,
		compactEvery: 1_000_000_000,
		compactWhenIdle: false,
	});
	await idb.clear();
	const appendTimes: number[] = [];
	const timedLog: LogPersistenceAdapter = {
		compactEvery: idb.compactEvery,
		compactWhenIdle: idb.compactWhenIdle,
		loadLog: () => idb.loadLog(),
		compactLog: (s, c) => idb.compactLog(s, c),
		async appendLog(records) {
			const t0 = performance.now();
			await idb.appendLog(records);
			appendTimes.push(performance.now() - t0);
		},
	};
	const compactionRows: Record<string, number>[] = [];
	const appendAt: Record<number, number> = {};
	const tails = [0, 32, 128, 256, p.blocks].filter(
		(l, i, a) => l <= p.blocks && a.indexOf(l) === i,
	);
	const logNode = await createNode(await options(timedLog));
	const logLatency = await drive(logNode, async (blocks) => {
		appendAt[blocks] = round(median(appendTimes.slice(-20)));
		const t0 = performance.now();
		const dump = await logNode.dumpState();
		const t1 = performance.now();
		const scratch = createIndexedDBPersistence({
			db: `${p.db}-base dump-probe`,
		});
		await scratch.compactLog(dump, blocks);
		const t2 = performance.now();
		const legacy = createIndexedDBPersistence({
			db: `${p.db}-whole-probe`,
			log: false,
		});
		await legacy.save(dump);
		const t3 = performance.now();
		compactionRows.push({
			blocks,
			dumpBytes: JSON.stringify(dump).length,
			dumpMs: round(t1 - t0),
			compactionWriteMs: round(t2 - t1),
			wholeSaveMs: round(t3 - t2),
		});
	});
	const fullLog = (await idb.loadLog())!;
	const logHead = await logNode.request({
		method: 'eth_blockNumber',
		params: [],
	});
	await logNode.dispose();

	// ---- the whole dump after every block (what a block cost before) ----
	const wholeDb = `${p.db}-whole`;
	const whole = createIndexedDBPersistence({db: wholeDb, log: false});
	await deleteDb(wholeDb);
	const wholeNode = await createNode(await options(whole));
	const wholeLatency = await drive(wholeNode);
	await wholeNode.dispose();

	// ---- reload against the log's length ----
	// Each store is built from the LOG node's own records (its genesis carries
	// that node's wall-clock timestamp, so no other node's dump would do): a
	// base dump that is the replay of the log up to `blocks - L`, then the last
	// L records.
	const reloads: Record<string, number>[] = [];
	for (const tail of tails) {
		const db = `${p.db}-reload-${tail}`;
		const store = createIndexedDBPersistence({db, compactWhenIdle: false});
		await store.clear();
		const coversSeq = p.blocks + 1 - tail; // deploy is seq 1, block k is seq k + 1
		// The base: a node over the log node's genesis base dump, replaying the
		// records up to `coversSeq`, then dumped.
		const builder = await createNode(
			await options({
				compactWhenIdle: false,
				loadLog: async () => ({
					base: fullLog.base,
					covers: 0,
					records: fullLog.records.filter((r) => r.seq <= coversSeq),
				}),
				appendLog: async () => {},
				compactLog: async () => {},
			}),
		);
		// The base dump's `logTip` is the digest of the record it covers, which
		// is what the next record names as its `prev`.
		const next = fullLog.records.find((r) => r.seq === coversSeq + 1);
		await store.compactLog(
			{...(await builder.dumpState()), ...(next ? {logTip: next.prev} : {})},
			coversSeq,
		);
		await builder.dispose();
		await store.appendLog(fullLog.records.filter((r) => r.seq > coversSeq));
		const t0 = performance.now();
		const reloaded = await createNode(
			await options(createIndexedDBPersistence({db, compactWhenIdle: false})),
		);
		const ms = performance.now() - t0;
		const head = await reloaded.request({
			method: 'eth_blockNumber',
			params: [],
		});
		await reloaded.dispose();
		reloads.push({tail, ms: round(ms), sameHead: head === logHead ? 1 : 0});
	}

	return {
		blocks: p.blocks,
		checkpoints,
		latency: {none: noneLatency, log: logLatency, wholeDump: wholeLatency},
		appendMs: appendAt,
		compactions: compactionRows,
		reloads,
	};
}

function deleteDb(name: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.deleteDatabase(name);
		req.onsuccess = () => resolve();
		req.onerror = () => reject(req.error);
		req.onblocked = () => resolve();
	});
}
