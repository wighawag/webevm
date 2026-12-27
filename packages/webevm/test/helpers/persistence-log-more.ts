/**
 * persistence-log-more.ts: the rest of the persistence log battery (ADR 0019),
 * run by ./persistence-log.ts on both engines: every method the node answers
 * called once and reloaded, the bare-options configuration, the failure paths
 * that compact instead of appending, a store that cannot be written, the
 * receipts digest, `computeStateRoot` toggled, `dispose`, compaction that
 * cannot stall, two writers on one store, and opening a store writing nothing.
 */
import {
	createNode,
	createIndexedDBPersistence,
	type NodeOptions,
	type SlimNode,
} from '../../src/index.js';
import type {SerializedReceipt} from '../../src/types.js';
import {receiptsDigest} from '../../src/node.js';
import {
	MemoryLog,
	SCENARIO,
	account,
	account2,
	firstDifference,
	fingerprint,
	runScenario,
	sleep,
	walletFor,
} from './persistence-log-scenario.js';
import type {Hex} from 'viem';

type NodeFactory = (
	persistence: NodeOptions['persistence'],
	extra?: NodeOptions,
) => Promise<SlimNode>;
type ReloadDiff = (
	a: SlimNode | Record<string, unknown>,
	adapter: NodeOptions['persistence'],
	extra?: NodeOptions,
) => Promise<string | undefined>;

const ADDR = '0x00000000000000000000000000000000000000aa';
const word = (n: number) => '0x' + n.toString(16).padStart(64, '0');

async function signed(nonce: number, value = 1n, from = account): Promise<Hex> {
	return from.signTransaction({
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

/**
 * EVERY METHOD THE NODE ANSWERS, called once on a fresh node, then the node's
 * storage loaded into another: if a method changed the chain without a record
 * (or a compaction), the reload differs. `methods` is every `case` label of the
 * request switch, read from `src/node.ts` by the spec, so a method added later
 * is untested (and reported) until it has an entry here.
 */
const STATE_CHEATS = [
	'evm_setBalance',
	'hardhat_setBalance',
	'anvil_setBalance',
	'evm_setNonce',
	'hardhat_setNonce',
	'anvil_setNonce',
	'evm_setCode',
	'hardhat_setCode',
	'anvil_setCode',
	'evm_setStorageAt',
	'hardhat_setStorageAt',
	'anvil_setStorageAt',
	'evm_setAccount',
];
type Params = (n: SlimNode) => Promise<unknown[]>;
const fixed =
	(p: unknown[]): Params =>
	async () =>
		p;
const PARAMS: Record<string, Params> = {
	// state cheats (records)
	evm_setBalance: fixed([ADDR, '0x10']),
	hardhat_setBalance: fixed([ADDR, '0x11']),
	anvil_setBalance: fixed([ADDR, '0x12']),
	evm_setNonce: fixed([ADDR, '0x3']),
	hardhat_setNonce: fixed([ADDR, '0x4']),
	anvil_setNonce: fixed([ADDR, '0x5']),
	evm_setCode: fixed([ADDR, '0x6001']),
	hardhat_setCode: fixed([ADDR, '0x6002']),
	anvil_setCode: fixed([ADDR, '0x6003']),
	evm_setStorageAt: fixed([ADDR, '0x1', '0x07']),
	hardhat_setStorageAt: fixed([ADDR, '0x2', word(8)]),
	anvil_setStorageAt: fixed([ADDR, '0x3', word(9)]),
	evm_setAccount: fixed([
		ADDR,
		{balance: '0x5', nonce: '0x1', code: '0x6000', storage: {'0x4': word(4)}},
	]),
	// blocks
	evm_mine: fixed([]),
	anvil_mine: fixed(['0x2']),
	hardhat_mine: fixed(['0x1', '0x3']),
	eth_sendRawTransaction: async () => [await signed(0)],
	eth_sendRawTransactionSync: async () => [await signed(0)],
	evm_sendRawTransactionAs: async () => [
		await signed(0, 1n, account2),
		account.address,
	],
	evm_sendRawTransactionSyncAs: async () => [
		await signed(0, 1n, account2),
		account.address,
	],
	// replaces the chain (after a snapshot and a cheat, see `everyMethod`)
	evm_revert: fixed(['0x0']),
	anvil_revert: fixed(['0x0']),
	evm_snapshot: fixed([]),
	anvil_snapshot: fixed([]),
	// the clock
	evm_increaseTime: fixed([100]),
	evm_setNextBlockTimestamp: fixed([4_000_000_000]),
	anvil_setBlockTimestampInterval: fixed([5]),
	anvil_removeBlockTimestampInterval: fixed([]),
	// reads
	eth_blockNumber: fixed([]),
	eth_chainId: fixed([]),
	net_version: fixed([]),
	eth_gasPrice: fixed([]),
	eth_maxPriorityFeePerGas: fixed([]),
	eth_call: fixed([{from: account.address, to: ADDR}, 'latest']),
	eth_estimateGas: fixed([{from: account.address, to: ADDR, value: '0x1'}]),
	eth_fillTransaction: fixed([{from: account.address, to: ADDR}]),
	eth_feeHistory: fixed(['0x1', 'latest', [50]]),
	eth_getBalance: fixed([ADDR, 'latest']),
	eth_getCode: fixed([ADDR, 'latest']),
	eth_getStorageAt: fixed([ADDR, '0x0', 'latest']),
	eth_getTransactionCount: fixed([ADDR, 'latest']),
	eth_getBlockByNumber: fixed(['latest', true]),
	eth_getBlockByHash: async (n) => [
		(
			(await n.request({
				method: 'eth_getBlockByNumber',
				params: ['0x0', false],
			})) as any
		).hash,
		false,
	],
	eth_getTransactionByHash: fixed(['0x' + '00'.repeat(32)]),
	eth_getTransactionReceipt: fixed(['0x' + '00'.repeat(32)]),
	eth_getLogs: fixed([{fromBlock: '0x0'}]),
	eth_subscribe: fixed(['newHeads']),
	eth_unsubscribe: fixed(['0x1']),
	// refused: this node has no `debugTrace` (./debug-trace-safety.ts has one)
	debug_traceTransaction: fixed(['0x' + '00'.repeat(32)]),
	debug_traceCall: fixed([{to: ADDR}, 'latest']),
	// refused (execution-only)
	eth_accounts: fixed([]),
	eth_sendTransaction: fixed([{from: account.address, to: ADDR}]),
	eth_sign: fixed([account.address, '0x00']),
	eth_signTransaction: fixed([{from: account.address}]),
	personal_sign: fixed(['0x00', account.address]),
	personal_unlockAccount: fixed([account.address, '']),
	wallet_addEthereumChain: fixed([{}]),
	wallet_switchEthereumChain: fixed([{chainId: '0x1'}]),
};

export async function runMorePersistenceLogChecks(
	node: NodeFactory,
	reloadDiff: ReloadDiff,
	methods: string[],
	db: string,
) {
	// ---- every method ----
	const everyMethod: Record<
		string,
		{outcome: string; cheatRecord?: boolean; diff: string | undefined}
	> = {};
	for (const method of methods) {
		const params = PARAMS[method];
		if (params === undefined) {
			everyMethod[method] = {outcome: 'UNTESTED', diff: 'no PARAMS entry'};
			continue;
		}
		const mem = new MemoryLog();
		const a = await node(mem);
		if (method === 'evm_revert' || method === 'anvil_revert') {
			await a.request({method: 'evm_snapshot', params: []});
			await a.request({method: 'evm_setBalance', params: [ADDR, '0x77']});
			await a.mine();
		}
		let outcome = 'ok';
		try {
			await a.request({method, params: await params(a)});
		} catch (e) {
			outcome = `refused: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
		}
		// A block after it, so an effect that shows only in the next block (a
		// pending or block-environment change) is in what is compared.
		await a.mine();
		everyMethod[method] = {
			outcome,
			...(STATE_CHEATS.includes(method)
				? {
						cheatRecord: mem.records.some(
							(r) => r.kind === 'cheat' && r.method === method,
						),
					}
				: {}),
			diff: await reloadDiff(a, mem.fork()),
		};
		await a.dispose();
	}

	// ---- bare options: no stateHistory, recover mode, no blockEnv ----
	const bareOptions = await (async () => {
		const bare: NodeOptions = {
			senderMode: 'recover',
			stateHistory: undefined,
			blockEnv: undefined,
		};
		const mem = new MemoryLog({compactEvery: 5});
		const a = await node(mem, bare);
		const steps = SCENARIO.filter(
			(s) => !s.name.startsWith('a trusted-sender'),
		);
		const perStep: (string | undefined)[] = [];
		await runScenario(
			{node: a, wallet: walletFor(a)},
			async () => {
				perStep.push(await reloadDiff(a, mem.fork(), bare));
			},
			steps,
		);
		await a.dispose();
		return {
			steps: perStep.length,
			diffs: perStep.filter((d) => d !== undefined),
		};
	})();

	// ---- failure paths that compact instead of appending ----
	const failurePaths = await (async () => {
		// A batch that fails after a transaction executed (manual mining, a gap
		// between two nonces): the first committed, no block was stored.
		const batch = await (async () => {
			const mem = new MemoryLog();
			const a = await node(mem, {miningConfig: {type: 'manual'}});
			await a.request({
				method: 'eth_sendRawTransaction',
				params: [await signed(0, 1n)],
			});
			await a.request({
				method: 'eth_sendRawTransaction',
				params: [await signed(2, 2n)],
			});
			let error = 'DID NOT FAIL';
			const before = mem.calls.length;
			await a.mine().catch((e) => (error = String(e?.message ?? e)));
			const calls = mem.calls.slice(before);
			const diff = await reloadDiff(a, mem.fork());
			await a.dispose();
			return {error: error.slice(0, 40), calls, diff};
		})();
		// `evm_setAccount` failing on its code after writing its balance.
		const setAccountHalf = await (async () => {
			const mem = new MemoryLog();
			const a = await node(mem);
			let error = 'DID NOT FAIL';
			const before = mem.calls.length;
			await a
				.request({
					method: 'evm_setAccount',
					params: [ADDR, {balance: '0x55', code: '0xzz'}],
				})
				.catch((e) => (error = String(e?.message ?? e)));
			const calls = mem.calls.slice(before);
			const balance = await a.request({
				method: 'eth_getBalance',
				params: [ADDR, 'latest'],
			});
			const diff = await reloadDiff(a, mem.fork());
			await a.dispose();
			return {error: error.slice(0, 40), calls, balance, diff};
		})();
		// `loadState` failing part way (a malformed account after a good one).
		const loadStatePart = await (async () => {
			const donor = await node(undefined);
			await donor.request({method: 'evm_setBalance', params: [ADDR, '0x99']});
			const dump = await donor.dumpState();
			await donor.dispose();
			const bad = {
				...dump,
				accounts: {
					...dump.accounts,
					['0x00000000000000000000000000000000000000bb']: '0xzz',
				},
			};
			const mem = new MemoryLog();
			const a = await node(mem);
			let error = 'DID NOT FAIL';
			const before = mem.calls.length;
			await a.loadState(bad).catch((e) => (error = String(e?.message ?? e)));
			const calls = mem.calls.slice(before);
			const diff = await reloadDiff(a, mem.fork());
			await a.dispose();
			return {error: error.slice(0, 40), calls, diff};
		})();
		return {batch, setAccountHalf, loadStatePart};
	})();

	// ---- a store that cannot be written ----
	const storageFailure = await (async () => {
		// An append fails, then the compaction a read owes fails too: the
		// transaction rejects, the read resolves (reporting it), the next read does
		// not retry, and the next transaction writes the base dump once the store
		// works again.
		const reads = await (async () => {
			const mem = new MemoryLog();
			const a = await node(mem);
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(0)],
			});
			mem.failNextAppend = true;
			mem.failCompactions = 1;
			let txError = 'DID NOT FAIL';
			await a
				.request({
					method: 'eth_sendRawTransactionSync',
					params: [await signed(1)],
				})
				.catch((e) => (txError = String(e?.message ?? e)));
			const c0 = mem.calls.length;
			const head = await a.request({method: 'eth_blockNumber', params: []});
			const firstRead = mem.calls.slice(c0);
			const c1 = mem.calls.length;
			await a.request({method: 'eth_blockNumber', params: []});
			const secondRead = mem.calls.slice(c1);
			const c2 = mem.calls.length;
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(2)],
			});
			const nextTx = mem.calls.slice(c2);
			const diff = await reloadDiff(a, mem.fork());
			await a.dispose();
			return {
				txError: txError.slice(0, 30),
				head,
				firstRead,
				secondRead,
				nextTx,
				diff,
			};
		})();
		// The base dump a fresh store is owed cannot be written (opening the
		// store writes nothing; the first transaction tries, before its block):
		// the transaction still mines, and its request writes a base dump
		// covering the block rather than appending over nothing.
		const startup = await (async () => {
			const mem = new MemoryLog();
			mem.failCompactions = 1;
			const a = await node(mem);
			const startCalls = [...mem.calls];
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(0)],
			});
			const diff = await reloadDiff(a, mem.fork());
			const calls = [...mem.calls];
			await a.dispose();
			return {startCalls, calls, diff};
		})();
		// An UNTAGGED base dump (0.10.0's) that cannot be rewritten tagged before
		// the first change: no record may be appended over it (a later load would
		// drop it).
		const untagged = await (async () => {
			const donor = await node(undefined);
			await donor.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(0)],
			});
			const dump = await donor.dumpState();
			await donor.dispose();
			const mem = new MemoryLog();
			mem.base = dump;
			mem.failCompactions = 1;
			const a = await node(mem);
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(1)],
			});
			const calls = [...mem.calls];
			const diff = await reloadDiff(a, mem.fork());
			await a.dispose();
			return {calls, diff};
		})();
		// What REPLACES the chain, after an earlier write failed, is a change like any
		// other: it fails when it is not saved, and a read that failed to save meanwhile
		// does not keep it from trying.
		const replaced: Record<string, unknown> = {};
		for (const how of ['evm_revert', 'loadState'] as const)
			for (const store of ['still fails', 'works again'] as const) {
				const mem = new MemoryLog();
				const a = await node(mem);
				const send = async (nonce: number) =>
					a.request({
						method: 'eth_sendRawTransactionSync',
						params: [await signed(nonce)],
					});
				await send(0);
				const id = await a.request({method: 'evm_snapshot', params: []});
				const dump = await a.dumpState();
				await send(1);
				mem.failNextAppend = true;
				await send(2).catch(() => {});
				// a read, whose write fails too
				mem.failCompactions = store === 'still fails' ? 3 : 1;
				await a.request({method: 'eth_blockNumber', params: []});
				const c0 = mem.calls.length;
				const answer = await (
					how === 'loadState'
						? a.loadState(dump)
						: a.request({method: 'evm_revert', params: [id]})
				).then(
					(out) => String(out),
					(e) => String(e?.message ?? e).slice(0, 18),
				);
				const calls = mem.calls.slice(c0).map((c) => c.replace(/ \d+$/, ''));
				// a read after it is a read: it answers, though its write fails as well
				const read = await a
					.request({method: 'eth_blockNumber', params: []})
					.catch((e) => String(e?.message ?? e));
				// the store works again: one that failed is still owed, and the next change saves it
				mem.failCompactions = 0;
				if (store === 'still fails')
					await a
						.request({
							method: 'evm_setBalance',
							params: [`0x${'99'.repeat(20)}`, '0x1'],
						})
						.catch(() => {});
				replaced[`${how}, the store ${store}`] = {
					answer,
					calls,
					read,
					diff: await reloadDiff(a, mem.fork()),
				};
				await a.dispose();
			}
		return {reads, startup, untagged, replaced};
	})();

	// ---- the receipts digest covers execution, not the serialisation ----
	const digest = await (async () => {
		const a = await node(undefined);
		const r = (await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signed(0)],
		})) as any;
		await a.dispose();
		const receipt: SerializedReceipt = {
			transactionHash: r.transactionHash,
			transactionIndex: 0,
			blockNumber: 1,
			blockHash: r.blockHash,
			from: r.from,
			to: r.to,
			contractAddress: null,
			cumulativeGasUsed: r.cumulativeGasUsed,
			gasUsed: r.gasUsed,
			effectiveGasPrice: r.effectiveGasPrice,
			status: 1,
			type: 2,
			logs: [],
			logsBloom: r.logsBloom,
		};
		const base = receiptsDigest([receipt]);
		// A field added, the keys reordered, a quantity written another way.
		const reshaped = JSON.parse(
			JSON.stringify({blobGasUsed: '0x0', ...receipt}),
		);
		const reordered = Object.fromEntries(
			Object.entries(reshaped).reverse(),
		) as any;
		reordered.gasUsed =
			'0x' + BigInt(receipt.gasUsed).toString(16).padStart(8, '0');
		return {
			sameUnderReshaping: receiptsDigest([reordered]) === base,
			gasChanges:
				receiptsDigest([
					{
						...receipt,
						gasUsed: '0x' + (BigInt(receipt.gasUsed) + 1n).toString(16),
					},
				]) !== base,
			statusChanges: receiptsDigest([{...receipt, status: 0}]) !== base,
			logChanges:
				receiptsDigest([
					{
						...receipt,
						logs: [{address: ADDR, topics: [], data: '0x01'} as any],
					},
				]) !== base,
		};
	})();

	// ---- computeStateRoot turned on or off between writing and reloading ----
	const rootToggle: Record<string, unknown> = {};
	for (const [writer, reader] of [
		[false, true],
		[true, false],
	] as const) {
		const mem = new MemoryLog({compactEvery: 1_000_000});
		const a = await node(mem, {computeStateRoot: writer});
		await runScenario(
			{node: a, wallet: walletFor(a)},
			undefined,
			SCENARIO.slice(0, 4),
		);
		let b: SlimNode | undefined;
		let error: string | undefined;
		try {
			b = await node(mem.fork(), {computeStateRoot: reader});
		} catch (e) {
			error = String((e as Error)?.message ?? e);
		}
		const pick = async (n: SlimNode) => {
			const f = await fingerprint(n, {historyBlocks: 16});
			const d = f.dump as any;
			return {
				receipts: f.receipts,
				logs: f.logs,
				hashes: (f.blocks as any[]).map((x) => x.hash),
				state: [d.accounts, d.code, d.storage],
				history: f.history,
			};
		};
		rootToggle[`${writer}->${reader}`] = {
			error,
			diff: b ? firstDifference(await pick(a), await pick(b)) : 'NOT LOADED',
		};
		await a.dispose();
		await b?.dispose();
	}

	// ---- dispose waits for background persistence ----
	const dispose = await (async () => {
		const mem = new MemoryLog({compactEvery: 2});
		const a = await node(mem);
		let open!: () => void;
		// The first transaction writes the genesis base dump the store is owed;
		// the policy's compaction after the second is the one held.
		await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signed(0)],
		});
		mem.compactGate = new Promise<void>((r) => (open = r));
		await a.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signed(1)],
		});
		let disposed = false;
		const d = a.dispose().then(() => (disposed = true));
		await sleep(40);
		const disposedWhileWriting = disposed;
		open();
		await d;
		// The caller clears the store and starts a new chain on it: the old base
		// dump has landed before `dispose` resolved, so nothing brings it back.
		mem.base = null;
		mem.covers = undefined;
		mem.records = [];
		const b = await node(mem);
		await sleep(40);
		const head = await b.request({method: 'eth_blockNumber', params: []});
		await b.dispose();
		const c = await node(mem.fork());
		const reloadedHead = await c.request({
			method: 'eth_blockNumber',
			params: [],
		});
		await c.dispose();
		return {disposedWhileWriting, disposedAfter: disposed, head, reloadedHead};
	})();

	// ---- compaction cannot stall ----
	const noStall = await (async () => {
		// Transactions and cheats issued WITHOUT awaiting, so a cheat always lands
		// between a block and the compaction it made due: the log must still be
		// compacted (a compaction no longer waits for a block boundary) and reload
		// exactly, stateHistory included.
		const mem = new MemoryLog({compactEvery: 2});
		const a = await node(mem);
		const all: Promise<unknown>[] = [];
		for (let i = 0; i < 8; i++) {
			all.push(
				a.request({
					method: 'eth_sendRawTransactionSync',
					params: [await signed(i)],
				}),
			);
			all.push(
				a.request({
					method: 'evm_setBalance',
					params: [ADDR, '0x' + (i + 1).toString(16)],
				}),
			);
		}
		await Promise.all(all);
		await sleep(30);
		const compactions = mem.calls.filter((c) => /^compact \d+$/.test(c)).length;
		const pipelined = {
			compactions,
			recordsLeft: mem.records.length,
			diff: await reloadDiff(a, mem.fork()),
		};
		await a.dispose();

		// A session that ends on a cheat still gets its idle compaction.
		const memIdle = new MemoryLog({
			compactEvery: 1_000_000,
			compactWhenIdle: {afterMs: 30, minRecords: 2},
		});
		const b = await node(memIdle);
		await b.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signed(0)],
		});
		await b.request({method: 'evm_setBalance', params: [ADDR, '0x1']});
		await sleep(120);
		const endsOnCheat = {
			compactions:
				memIdle.calls.filter((c) => /^compact \d+$/.test(c)).length - 1,
			recordsLeft: memIdle.records.length,
			diff: await reloadDiff(b, memIdle.fork()),
		};
		await b.dispose();
		return {pipelined, endsOnCheat};
	})();

	// ---- two writers on one store: one writer's chain, or a refusal ----
	// Two nodes on one store write records under the same `seq`s, and the last
	// write of each `seq` wins. When one writer wrote every surviving record, its
	// chain loads, exactly; when the survivors mix the two, the first block
	// whose parent is not the head refuses the load. Never a mixed chain.
	const twoWriters: Record<string, unknown> = {};
	for (const [label, aBlocks, bBlocks] of [
		['same length, b last', 2, 2],
		['a longer', 2, 1],
	] as const) {
		const name = `${db}-two-writers-${aBlocks}-${bBlocks}`;
		await createIndexedDBPersistence({db: name}).clear();
		const a = await node(createIndexedDBPersistence({db: name}));
		const b = await node(createIndexedDBPersistence({db: name}));
		for (let i = 0; i < Math.max(aBlocks, bBlocks); i++) {
			if (i < aBlocks)
				await a.request({
					method: 'eth_sendRawTransactionSync',
					params: [await signed(i, 1n)],
				});
			if (i < bBlocks)
				await b.request({
					method: 'eth_sendRawTransactionSync',
					params: [await signed(i, 2n)],
				});
		}
		const fpB = await fingerprint(b, {historyBlocks: 16});
		await a.dispose();
		await b.dispose();
		try {
			const c = await node(createIndexedDBPersistence({db: name}));
			const diffFromB = firstDifference(
				fpB,
				await fingerprint(c, {historyBlocks: 16}),
			);
			await c.dispose();
			twoWriters[label] = {loaded: true, diffFromB};
		} catch (e) {
			twoWriters[label] = {
				loaded: false,
				message: String((e as Error)?.message ?? e).slice(0, 160),
			};
		}
	}

	// ---- a base dump that replaces the chain starts a new record chain ----
	// Two nodes on one store, in step (B opens it once A has written to it, so
	// B restores A's chain and its tip). A replaces its chain (a `loadState` of a
	// foreign dump, or a revert); B then issues a cheat, whose record names the
	// OLD tip. Had A's base dump kept that tip, the reload would accept B's cheat
	// on A's replaced chain: a chain neither had. It must be refused; without
	// B's cheat (the control), A's chain loads.
	const replacedTip: Record<string, unknown> = {};
	const foreign = await (async () => {
		const f = await node(undefined, {chainId: 31337});
		await f.request({method: 'evm_setBalance', params: [ADDR, '0x4242']});
		await f.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signed(0, 9n)],
		});
		const d = await f.dumpState();
		await f.dispose();
		return d;
	})();
	for (const how of ['loadState', 'evm_revert'] as const)
		for (const cheatFromB of [true, false]) {
			const name = `${db}-replaced-tip-${how}-${cheatFromB}`;
			await createIndexedDBPersistence({db: name}).clear();
			const a = await node(createIndexedDBPersistence({db: name}));
			if (how === 'evm_revert')
				await a.request({method: 'evm_snapshot', params: []});
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(0)],
			});
			const b = await node(createIndexedDBPersistence({db: name}));
			if (how === 'loadState') await a.loadState(foreign);
			else await a.request({method: 'evm_revert', params: ['0x0']});
			const fpA = await fingerprint(a, {historyBlocks: 16});
			if (cheatFromB)
				await b.request({method: 'evm_setBalance', params: [ADDR, '0x77']});
			await a.dispose();
			await b.dispose();
			try {
				const c = await node(createIndexedDBPersistence({db: name}));
				const diffFromA = firstDifference(
					fpA,
					await fingerprint(c, {historyBlocks: 16}),
				);
				await c.dispose();
				replacedTip[`${how}, cheat from b: ${cheatFromB}`] = {
					loaded: true,
					diffFromA,
				};
			} catch (e) {
				replacedTip[`${how}, cheat from b: ${cheatFromB}`] = {
					loaded: false,
					message: String((e as Error)?.message ?? e).slice(0, 120),
				};
			}
		}

	// B opened the store while it was EMPTY, so it owes its own genesis base
	// dump: its first change writes it, replacing A's loaded chain, and the
	// store holds B's chain exactly (one writer's chain, never a mix).
	{
		const name = `${db}-replaced-tip-owed`;
		await createIndexedDBPersistence({db: name}).clear();
		const a = await node(createIndexedDBPersistence({db: name}));
		const b = await node(createIndexedDBPersistence({db: name}));
		await a.loadState(foreign);
		await b.request({method: 'evm_setBalance', params: [ADDR, '0x77']});
		const fpB = await fingerprint(b, {historyBlocks: 16});
		await a.dispose();
		await b.dispose();
		try {
			const c = await node(createIndexedDBPersistence({db: name}));
			const diffFromB = firstDifference(
				fpB,
				await fingerprint(c, {historyBlocks: 16}),
			);
			await c.dispose();
			replacedTip['b opened the empty store'] = {loaded: true, diffFromB};
		} catch (e) {
			replacedTip['b opened the empty store'] = {
				loaded: false,
				message: String((e as Error)?.message ?? e).slice(0, 120),
			};
		}
	}

	const openWritesNothing = await runOpenWritesNothingChecks(
		node,
		reloadDiff,
		db,
	);

	// ---- the old whole-dump IndexedDB adapter still reloads exactly ----
	const wholeDumpAdapter = await (async () => {
		const name = `${db}-whole-dump`;
		await new Promise<void>((resolve) => {
			const r = indexedDB.deleteDatabase(name);
			r.onsuccess = r.onerror = r.onblocked = () => resolve();
		});
		const a = await node(createIndexedDBPersistence({db: name, log: false}));
		await runScenario(
			{node: a, wallet: walletFor(a)},
			undefined,
			SCENARIO.slice(0, 6),
		);
		const diff = await reloadDiff(
			a,
			createIndexedDBPersistence({db: name, log: false}),
		);
		await a.dispose();
		return {diff};
	})();

	// ---- the recovery recipe the README gives for a refused chain ----
	// Keep the base dump, drop the tail that does not replay:
	//   const saved = await adapter.loadLog(); if (saved?.base) await adapter.save(saved.base);
	const recovery = await (async () => {
		const name = `${db}-recovery`;
		const adapter = createIndexedDBPersistence({
			db: name,
			compactWhenIdle: false,
			compactEvery: 3,
		});
		await adapter.clear();
		const a = await node(adapter);
		for (let i = 0; i < 5; i++)
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(i)],
			});
		await a.dispose();
		const saved = (await adapter.loadLog())!;
		const baseHead = saved.base!.blocks[saved.base!.blocks.length - 1].number;
		// Damage the last record, so the chain no longer replays.
		const last = {
			...saved.records[saved.records.length - 1],
			outcome: '0x' + '00'.repeat(32),
		};
		await adapter.appendLog([last as any]);
		let refused = 'DID NOT REFUSE';
		await node(createIndexedDBPersistence({db: name})).then(
			(n) => n.dispose(),
			(e) => (refused = String(e?.message ?? e)),
		);
		// The recipe, as the README writes it.
		const again = await adapter.loadLog();
		if (again?.base) await adapter.save(again.base);
		const b = await node(createIndexedDBPersistence({db: name}));
		const head = Number(
			await b.request({method: 'eth_blockNumber', params: []}),
		);
		await b.dispose();
		return {
			refused: refused.slice(0, 60),
			baseHead,
			recordsDropped: saved.records.length,
			head,
		};
	})();

	return {
		openWritesNothing,
		replacedTip,
		recovery,
		everyMethod,
		bareOptions,
		failurePaths,
		storageFailure,
		digest,
		rootToggle,
		dispose,
		noStall,
		twoWriters,
		wholeDumpAdapter,
	};
}

/**
 * OPENING A STORE WRITES NOTHING (0.11.1, ADR 0019's amendment). A node that
 * only reads, then disposes, leaves the store exactly as it found it, so a later
 * node with other genesis options builds its own genesis (0.11.0 wrote the
 * genesis base dump in `createNode`, and an app's restore probe fixed an
 * unfunded genesis for every later node). The base dump is written by the
 * first change, BEFORE that change's record; a crash between the two leaves
 * the base dump, and a crash during it leaves the store as it was.
 */
async function runOpenWritesNothingChecks(
	node: NodeFactory,
	reloadDiff: ReloadDiff,
	db: string,
) {
	const FUNDED = '0x00000000000000000000000000000000000f00d5';
	const fundedElsewhere: NodeOptions = {
		initialBalances: {[FUNDED]: 0x1234n},
	};
	// Every kind of read, a snapshot and a dump included.
	async function reads(n: SlimNode): Promise<void> {
		await n.request({method: 'eth_blockNumber', params: []});
		await n.request({
			method: 'eth_getBalance',
			params: [account.address, 'latest'],
		});
		await n.request({
			method: 'eth_call',
			params: [{from: account.address, to: ADDR, data: '0x'}, 'latest'],
		});
		await n.request({
			method: 'eth_estimateGas',
			params: [{from: account.address, to: ADDR, value: '0x1'}],
		});
		await n.request({
			method: 'eth_getBlockByNumber',
			params: ['latest', true],
		});
		await n.request({method: 'evm_snapshot', params: []});
		await n.dumpState();
	}
	const balanceOf = async (n: SlimNode, who: string) =>
		n.request({method: 'eth_getBalance', params: [who, 'latest']});

	// An empty store: read, then dispose with a read still queued.
	const emptyStore = await (async () => {
		const mem = new MemoryLog();
		const a = await node(mem);
		await reads(a);
		const queued = a.request({method: 'eth_blockNumber', params: []});
		await a.dispose();
		await queued;
		const calls = [...mem.calls];
		const empty = mem.base === null && mem.records.length === 0;
		const b = await node(mem, fundedElsewhere);
		const ownGenesis = await balanceOf(b, FUNDED);
		await b.dispose();
		return {calls, empty, ownGenesis};
	})();

	// The same on the real IndexedDB adapter.
	const emptyIndexedDB = await (async () => {
		const name = `${db}-open-writes-nothing`;
		const adapter = createIndexedDBPersistence({db: name});
		await adapter.clear();
		const a = await node(createIndexedDBPersistence({db: name}));
		await reads(a);
		await a.dispose();
		const stored = await adapter.loadLog();
		const b = await node(
			createIndexedDBPersistence({db: name}),
			fundedElsewhere,
		);
		const ownGenesis = await balanceOf(b, FUNDED);
		await b.dispose();
		return {stored, ownGenesis};
	})();

	// The first change writes the base dump (the state as the node opened it),
	// then its own record; the reload is exact.
	const firstChange: Record<string, unknown> = {};
	for (const kind of ['block', 'cheat'] as const) {
		const mem = new MemoryLog();
		const a = await node(mem);
		await reads(a);
		if (kind === 'block')
			await a.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(0)],
			});
		else await a.request({method: 'evm_setBalance', params: [ADDR, '0x77']});
		firstChange[kind] = {
			calls: [...mem.calls],
			baseBlocks: mem.base?.blocks.length,
			covers: mem.covers,
			records: mem.records.map((r) => `${r.kind} ${r.seq}`),
			diff: await reloadDiff(a, mem.fork()),
		};
		await a.dispose();
	}

	// Interval mining: the first block the timer mines writes it.
	const interval = await (async () => {
		const mem = new MemoryLog();
		const extra: NodeOptions = {
			miningConfig: {type: 'interval', intervalMs: 40},
		};
		const a = await node(mem, extra);
		await sleep(150);
		await a.dispose();
		await a.request({method: 'eth_blockNumber', params: []});
		return {
			firstCalls: mem.calls.slice(0, 3),
			diff: await reloadDiff(a, mem.fork()),
		};
	})();

	// A `loadState` first: one base dump, of the loaded chain.
	const loadStateFirst = await (async () => {
		const donor = await node(undefined);
		await donor.request({method: 'evm_setBalance', params: [ADDR, '0x99']});
		await donor.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signed(0)],
		});
		const dump = await donor.dumpState();
		await donor.dispose();
		const mem = new MemoryLog();
		const a = await node(mem);
		await a.loadState(dump);
		const calls = [...mem.calls];
		const diff = await reloadDiff(a, mem.fork());
		await a.dispose();
		return {calls, diff};
	})();

	// A snapshot taken on the unwritten store, then a cheat (which writes the
	// base dump, then its record), then the revert: the store gets the reverted
	// chain as a base dump of its own, the cheat it undid nowhere.
	const revertFirst = await (async () => {
		const mem = new MemoryLog();
		const a = await node(mem);
		const id = await a.request({method: 'evm_snapshot', params: []});
		await a.request({method: 'evm_setBalance', params: [ADDR, '0x77']});
		await a.request({method: 'evm_revert', params: [id]});
		const calls = [...mem.calls];
		const diff = await reloadDiff(a, mem.fork());
		await a.dispose();
		return {calls, diff};
	})();

	// A crash between the base dump and the first record: the request never
	// resolves, the base dump is durable, and a reload is the chain as opened.
	const crashBeforeRecord = await (async () => {
		const mem = new MemoryLog();
		const a = await node(mem);
		const before = await fingerprint(a, {historyBlocks: 16});
		mem.crash = {at: 'append', keep: 0};
		let resolved = false;
		void a
			.request({
				method: 'eth_sendRawTransactionSync',
				params: [await signed(0)],
			})
			.then(() => (resolved = true));
		await sleep(50);
		return {
			resolved,
			calls: [...mem.calls],
			baseWritten: mem.base !== null && mem.covers === 0,
			records: mem.records.length,
			diff: await reloadDiff(before, mem.fork()),
		};
	})();

	// A crash DURING that base dump: the store is still empty, so a reload
	// builds the genesis again (pinned here, so it is the same one).
	const crashDuringBase = await (async () => {
		const pinned: NodeOptions = {genesisTimestamp: 1_700_000_000n};
		const mem = new MemoryLog();
		const a = await node(mem, pinned);
		const before = await fingerprint(a, {historyBlocks: 16});
		mem.crash = {at: 'compact'};
		let resolved = false;
		void a
			.request({method: 'evm_setBalance', params: [ADDR, '0x77']})
			.then(() => (resolved = true));
		await sleep(50);
		return {
			resolved,
			empty: mem.base === null && mem.records.length === 0,
			diff: await reloadDiff(before, mem.fork(), pinned),
		};
	})();

	// The owed base dump starts a NEW record chain (a fresh tip). W and Z open
	// one empty store; W writes its base dump and a block; Z, with other
	// genesis balances, then writes its own base dump (covering nothing, so W's
	// record stays) and dies before its record lands. W's record must not
	// replay onto Z's genesis: refused at the record chain.
	const freshTip = await (async () => {
		const mem = new MemoryLog();
		const w = await node(mem);
		const z = await node(mem, {
			initialBalances: {
				[account.address]: 10n ** 24n,
				[account2.address]: 10n ** 24n,
				[FUNDED]: 0x1234n,
			},
		});
		await w.request({
			method: 'eth_sendRawTransactionSync',
			params: [await signed(0)],
		});
		await w.dispose();
		mem.crash = {at: 'append', keep: 0};
		void z.request({method: 'evm_setBalance', params: [ADDR, '0x77']});
		await sleep(50);
		const calls = [...mem.calls];
		let message = 'DID NOT REFUSE';
		await node(mem.fork()).then(
			(n) => n.dispose(),
			(e) => (message = String(e?.message ?? e).slice(0, 160)),
		);
		return {calls, message};
	})();

	return {
		freshTip,
		emptyStore,
		emptyIndexedDB,
		firstChange,
		interval,
		loadStateFirst,
		revertFirst,
		crashBeforeRecord,
		crashDuringBase,
	};
}
