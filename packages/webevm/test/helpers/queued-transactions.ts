/**
 * queued-transactions.ts: what a node that does not mine at once makes of the
 * transactions waiting for the next block.
 *
 *   - `estimate`: a gas limit is measured AFTER the queued transactions, as anvil and
 *     Hardhat measure it, since the transaction it is for is mined after them. `latest`
 *     is the head without them. The estimation leaves nothing behind.
 *   - `interval`: a transaction that cannot run costs the others nothing. One waits for
 *     an earlier nonce, whichever came first; one that can no longer run is dropped.
 *   - `refused`: what the timer would drop, and can be told when it is sent, is refused
 *     then, in the words automatic mining uses, by every method that sends.
 *   - `affordable`: what is NOT refused, because it can still run: several transactions
 *     that are affordable one by one, and one that a waiting transfer will pay for.
 *   - `sync`: a caller that waits for its transaction hears why it cannot run.
 *   - `manual`: `mine()` still fails, for the caller who queued it.
 *   - `reload`: the persistence log holds what was mined, and replays to the same head.
 *
 * ENGINE-PARAMETERISED: test/queued-transactions.spec.ts runs it on the default engine,
 * test/revm-queued-transactions.spec.ts on revm.
 */
import {createIndexedDBPersistence} from '../../src/index.js';
import {createNode} from '../../src/node.js';
import type {NodeOptions, SlimNode} from '../../src/types.js';
import {privateKeyToAccount} from 'viem/accounts';
import {keccak256} from 'viem';
import type {EngineFactory} from './conformance.js';
import {BASE_FEE, CHAIN_ID} from './post-state.js';

const key = (n: number) =>
	`0x${n.toString(16).padStart(64, '0')}` as `0x${string}`;
const [A, B, C] = [0xa1, 0xb2, 0xc3].map((n) => privateKeyToAccount(key(n)));
const SINK = '0x0000000000000000000000000000000000000111';
/**
 * Costs more once called: `if (slot 0) {slot 1 = 1; slot 2 = 1} else slot 0 = 1`, so a
 * limit measured before the first call is too low for the second.
 */
const DEARER = '0x0000000000000000000000000000000000000222';
const DEARER_CODE = '0x5f54600a5760015f55005b6001600155600160025500';

/** Writes a slot in any block but block 0: tells the head's block from the next one. */
const NOT_IN_GENESIS = '0x0000000000000000000000000000000000000333';
const NOT_IN_GENESIS_CODE = '0x43600557005b60015f5500';

const rq = <T = any>(node: SlimNode, method: string, ...params: unknown[]) =>
	node.request({method, params}) as Promise<T>;
const outcome = (p: Promise<unknown>) =>
	p.then(
		() => 'accepted',
		(e) => String((e as Error).message),
	);

async function nodeWith(
	makeEngine: EngineFactory | undefined,
	type: 'auto' | 'manual' | 'interval',
	extra: NodeOptions = {},
): Promise<SlimNode> {
	return createNode({
		chainId: CHAIN_ID,
		// The timer never fires here: `evm_mine` mines as it does.
		miningConfig: type === 'interval' ? {type, intervalMs: 3_600_000} : {type},
		initialBalances: Object.fromEntries(
			[A, B, C].map(({address}) => [address, 10n ** 20n]),
		),
		initialState: {
			[DEARER]: {code: DEARER_CODE},
			[NOT_IN_GENESIS]: {code: NOT_IN_GENESIS_CODE},
		},
		engine: makeEngine ? await makeEngine() : undefined,
		...extra,
	});
}

type Account = typeof A;
const signed = (
	from: Account,
	nonce: number,
	to: string = SINK,
	gas = 21_000n,
	value = to === SINK ? 1n : 0n,
) =>
	from.signTransaction({
		chainId: CHAIN_ID,
		type: 'eip1559',
		nonce,
		gas,
		maxFeePerGas: BASE_FEE,
		maxPriorityFeePerGas: 0n,
		to: to as `0x${string}`,
		value,
	});
const send = async (node: SlimNode, ...args: Parameters<typeof signed>) =>
	rq<string>(node, 'eth_sendRawTransaction', await signed(...args));
const minedIn = async (node: SlimNode, hash: string) => {
	const receipt = await rq(node, 'eth_getTransactionReceipt', hash);
	if (!receipt) return null;
	// The block it names must be one the node has, with the transaction in it.
	const block = await rq(node, 'eth_getBlockByHash', receipt.blockHash, false);
	return block?.transactions.includes(hash)
		? Number(receipt.blockNumber)
		: 'a block that does not exist';
};

async function estimateChecks(makeEngine: EngineFactory | undefined) {
	const out: Record<string, unknown> = {};
	for (const type of ['manual', 'interval'] as const) {
		const node = await nodeWith(makeEngine, type, {
			computeStateRoot: true,
			stateHistory: {blocks: 4},
		});
		try {
			const call = {from: B.address, to: DEARER};
			const estimate = async (...block: unknown[]) =>
				Number(await rq(node, 'eth_estimateGas', call, ...block));
			const root = await node.getStateRoot();
			const alone = await estimate();
			await send(node, A, 0, DEARER, 100_000n);
			// One that cannot run is not counted, and stops nothing.
			await send(node, C, 7, DEARER, 100_000n);
			const measured = {
				default: await estimate(),
				pending: await estimate('pending'),
				latest: await estimate('latest'),
				number: await estimate('0x0'),
				filled: Number((await rq(node, 'eth_fillTransaction', call)).tx.gas),
			};
			const other = {from: B.address, to: NOT_IN_GENESIS};
			const block = {
				head: Number(await rq(node, 'eth_estimateGas', other, 'latest')),
				next: Number(await rq(node, 'eth_estimateGas', other)),
			};
			// Over the queue's state, an override that makes one of the two writes free.
			const one = '0x' + '1'.padStart(64, '0');
			const overridden = await estimate('pending', {
				[DEARER]: {stateDiff: {[one]: one}},
			});
			const untouched =
				(await node.getStateRoot()) === root &&
				(await rq(node, 'eth_getTransactionCount', A.address, 'latest')) ===
					'0x0' &&
				(await rq(node, 'eth_blockNumber')) === '0x0';
			if (type === 'manual') {
				out[type] = {alone, ...measured, block, overridden, untouched};
				continue;
			}
			const hash = await send(node, B, 0, DEARER, BigInt(measured.default));
			await rq(node, 'evm_mine');
			const receipt = await rq(node, 'eth_getTransactionReceipt', hash);
			out[type] = {
				alone,
				...measured,
				block,
				overridden,
				untouched,
				status: receipt.status,
				afterwards: await estimate(),
			};
		} finally {
			await node.dispose();
		}
	}
	return out;
}

async function intervalChecks(makeEngine: EngineFactory | undefined) {
	const node = await nodeWith(makeEngine, 'interval');
	const warnings: string[] = [];
	const {warn} = console;
	console.warn = (...args) => warnings.push(args.join(' '));
	try {
		// In one block: B's nonce 5 waits, and A's come in the wrong order.
		const waiting = await send(node, B, 1);
		const second = await send(node, A, 1);
		const first = await send(node, A, 0);
		const other = await send(node, C, 0);
		await rq(node, 'evm_mine');
		const one = {
			waiting: await minedIn(node, waiting),
			second: await minedIn(node, second),
			first: await minedIn(node, first),
			other: await minedIn(node, other),
		};
		await rq(node, 'evm_mine');
		const stillWaiting = await minedIn(node, waiting);
		// What it waits for comes.
		await send(node, B, 0);
		await rq(node, 'evm_mine');
		const two = await minedIn(node, waiting);
		// Both could run when they were sent. The second with one nonce, and the one
		// whose sender lost its balance since, are dropped, for good.
		const fine = await send(node, A, 2);
		const twin = await send(node, A, 2, SINK, 30_000n);
		const poor = await send(node, C, 1);
		await rq(node, 'evm_setBalance', C.address, '0x1');
		await rq(node, 'evm_mine');
		await rq(node, 'evm_mine');
		return {
			one,
			stillWaiting,
			two,
			dropped: [await minedIn(node, twin), await minedIn(node, poor)],
			// The client can ask again: the node says why it cannot run.
			again: await outcome(send(node, C, 1)),
			fine: await minedIn(node, fine),
			sink: Number(await rq(node, 'eth_getBalance', SINK, 'latest')),
			warnings,
			twin,
			poor,
		};
	} finally {
		console.warn = warn;
		await node.dispose();
	}
}

/** Nobody funded it. */
const POOR = privateKeyToAccount(key(0xd4));
const ETHER = 10n ** 18n;
/** Holds code, so it may not send (EIP-3607). Its key does not matter. */
const CONTRACT = DEARER;

const failure = (p: Promise<unknown>) =>
	p.then(
		(result) => ({code: 'accepted', message: String(result)}),
		(e) => ({code: (e as any).code, message: String((e as Error).message)}),
	);

async function refusedChecks(makeEngine: EngineFactory | undefined) {
	const out: Record<string, any> = {};
	for (const type of ['auto', 'interval', 'manual'] as const) {
		const node = await nodeWith(makeEngine, type, {
			senderMode: 'trusted',
			computeStateRoot: true,
			stateHistory: {blocks: 4},
		});
		try {
			const mine = () => rq(node, 'evm_mine');
			await send(node, A, 0);
			if (type !== 'auto') await mine();
			// Something waits, so a sender that cannot pay is looked for in the queue too.
			if (type === 'interval') await send(node, C, 0);
			const root = await node.getStateRoot();
			const head = await rq(node, 'eth_blockNumber');

			const sends = {
				unfunded: await signed(POOR, 0),
				overItsBalance: await signed(B, 0, SINK, 21_000n, 100n * ETHER),
				replay: await signed(A, 0, SINK, 30_000n),
				legacyBelowBaseFee: await B.signTransaction({
					chainId: CHAIN_ID,
					type: 'legacy',
					nonce: 0,
					gas: 21_000n,
					gasPrice: BASE_FEE - 1n,
					to: SINK,
				}),
				belowBaseFee: await B.signTransaction({
					chainId: CHAIN_ID,
					type: 'eip1559',
					nonce: 0,
					gas: 21_000n,
					maxFeePerGas: BASE_FEE - 1n,
					maxPriorityFeePerGas: 0n,
					to: SINK,
				}),
			};
			const senders = {
				unfunded: POOR,
				overItsBalance: B,
				replay: A,
				legacyBelowBaseFee: B,
				belowBaseFee: B,
			};
			const refused: Record<string, unknown> = {};
			for (const name of Object.keys(sends) as (keyof typeof sends)[]) {
				// `manual` keeps what it accepts, and `mine()` is then lost for the others.
				if (type === 'manual' && !name.endsWith('BaseFee')) continue;
				const raw = sends[name];
				const from = senders[name].address;
				refused[name] = [
					await failure(rq(node, 'eth_sendRawTransaction', raw)),
					await failure(rq(node, 'eth_sendRawTransactionSync', raw)),
					await failure(rq(node, 'evm_sendRawTransactionAs', raw, from)),
					await failure(rq(node, 'evm_sendRawTransactionSyncAs', raw, from)),
				];
			}
			if (type !== 'manual') {
				await rq(node, 'evm_setBalance', CONTRACT, '0x' + ETHER.toString(16));
				refused.contract = [
					await failure(
						rq(
							node,
							'evm_sendRawTransactionAs',
							await signed(POOR, 0),
							CONTRACT,
						),
					),
				];
				await rq(node, 'evm_setBalance', CONTRACT, '0x0');
			}
			out[type] = {
				refused,
				untouched:
					(await node.getStateRoot()) === root &&
					(await rq(node, 'eth_blockNumber')) === head,
			};
			if (type !== 'interval') continue;
			// A nonce ahead does not hide that nobody can pay.
			out.ahead = await failure(
				rq(node, 'eth_sendRawTransaction', await signed(POOR, 5)),
			);
			// Nothing refused was kept: once the sender can pay, it is not mined.
			await rq(node, 'evm_setBalance', POOR.address, '0x' + ETHER.toString(16));
			await mine();
			out.kept = await minedIn(node, keccak256(sends.unfunded));
			out.accepted = await failure(
				rq(node, 'eth_sendRawTransaction', sends.unfunded),
			);
			// An account that delegates its code (EIP-7702) may send.
			await rq(node, 'evm_setCode', B.address, `0xef0100${DEARER.slice(2)}`);
			const delegated = await send(node, B, 0);
			await mine();
			out.mined = [
				await minedIn(node, keccak256(sends.unfunded)),
				await minedIn(node, delegated),
			];
		} finally {
			await node.dispose();
		}
	}
	return out;
}

async function affordableChecks(makeEngine: EngineFactory | undefined) {
	const node = await nodeWith(makeEngine, 'interval');
	const {warn} = console;
	console.warn = () => {};
	try {
		const wei = (n: bigint) => '0x' + n.toString(16);
		const fee = 21_000n * BASE_FEE;
		const mine = () => rq(node, 'evm_mine');
		const fund = (n: bigint) =>
			rq(node, 'evm_setBalance', POOR.address, wei(n));
		// Each is affordable, not both: the node cannot tell before the first has run.
		await fund(ETHER);
		const both = [
			await send(node, POOR, 0, SINK, 21_000n, (6n * ETHER) / 10n),
			await send(node, POOR, 1, SINK, 21_000n, (6n * ETHER) / 10n),
		];
		await mine();
		const together = [
			await minedIn(node, both[0]),
			await minedIn(node, both[1]),
		];
		// The whole balance, to the wei, and one more.
		await fund(ETHER);
		const more = await failure(
			send(node, POOR, 1, SINK, 21_000n, ETHER - fee + 1n),
		);
		const exact = await send(node, POOR, 1, SINK, 21_000n, ETHER - fee);
		await mine();
		// Paid for by a transfer that waits before it, but not beyond it.
		await send(node, A, 0, POOR.address, 21_000n, ETHER);
		const beyond = await failure(
			send(node, POOR, 2, SINK, 21_000n, ETHER - fee + 1n),
		);
		const funded = await send(node, POOR, 2, SINK, 21_000n, ETHER - fee);
		// Sent again before it is mined, it is still accepted.
		const again = await send(node, POOR, 2, SINK, 21_000n, ETHER - fee);
		await mine();
		const left = await rq(node, 'eth_getBalance', POOR.address, 'latest');
		// The transfer that would pay runs after it: B's nonces came in the wrong order,
		// so the block meets the spender before the second of them.
		await send(node, B, 1, POOR.address, 21_000n, ETHER);
		await send(node, B, 0);
		const tooEarly = await failure(send(node, POOR, 3, SINK, 21_000n, 1n));
		await mine();
		// Its nonce is ahead, and the queue holds both the money and the nonce before it.
		await fund(0n);
		await send(node, A, 1, POOR.address, 21_000n, ETHER);
		const aheadOf = await send(node, POOR, 4);
		await send(node, POOR, 3);
		await mine();
		return {
			together,
			more,
			exact: await minedIn(node, exact),
			beyond,
			funded: await minedIn(node, funded),
			resent: again === funded,
			left,
			tooEarly,
			ahead: await minedIn(node, aheadOf),
		};
	} finally {
		console.warn = warn;
		await node.dispose();
	}
}

/** A wallet estimates first, and is told the same there. */
async function valueChecks(makeEngine: EngineFactory | undefined) {
	const node = await nodeWith(makeEngine, 'interval');
	try {
		const estimate = (from: string, value: bigint) =>
			failure(
				rq(node, 'eth_estimateGas', {
					from,
					to: SINK,
					value: '0x' + value.toString(16),
				}),
			);
		const before = await estimate(POOR.address, 1n);
		const whole = await estimate(B.address, 100n * ETHER);
		await send(node, A, 0, POOR.address, 21_000n, 1n);
		return {before, whole, after: await estimate(POOR.address, 1n)};
	} finally {
		await node.dispose();
	}
}

async function syncChecks(makeEngine: EngineFactory | undefined) {
	const node = await nodeWith(makeEngine, 'interval');
	try {
		const sync = async (...args: Parameters<typeof signed>) =>
			outcome(rq(node, 'eth_sendRawTransactionSync', await signed(...args)));
		const other = await send(node, C, 0);
		const gap = await sync(A, 3);
		const mined = await signed(B, 0);
		await rq(node, 'eth_sendRawTransactionSync', mined);
		const replay = await outcome(rq(node, 'eth_sendRawTransactionSync', mined));
		const cheap = await B.signTransaction({
			chainId: CHAIN_ID,
			type: 'eip1559',
			nonce: 1,
			gas: 21_000n,
			maxFeePerGas: 1n,
			maxPriorityFeePerGas: 0n,
			to: SINK,
		});
		const underpriced = await outcome(
			rq(node, 'eth_sendRawTransactionSync', cheap),
		);
		return {
			gap,
			replay,
			underpriced,
			other: await minedIn(node, other),
			fine: await sync(A, 0),
			// The refused one is gone: it does not come back once its turn would come.
			nonce: await rq(node, 'eth_getTransactionCount', A.address, 'pending'),
		};
	} finally {
		await node.dispose();
	}
}

async function snapshotChecks(makeEngine: EngineFactory | undefined) {
	const node = await nodeWith(makeEngine, 'interval');
	try {
		const waiting = await send(node, B, 1);
		await rq(node, 'evm_mine');
		const id = await rq(node, 'evm_snapshot');
		await send(node, B, 0);
		await rq(node, 'evm_mine');
		const mined = await minedIn(node, waiting);
		await rq(node, 'evm_revert', id);
		const taken = await minedIn(node, waiting);
		await send(node, B, 0);
		await rq(node, 'evm_mine');
		return {mined, taken, again: await minedIn(node, waiting)};
	} finally {
		await node.dispose();
	}
}

async function manualChecks(makeEngine: EngineFactory | undefined) {
	const node = await nodeWith(makeEngine, 'manual');
	try {
		await send(node, A, 4);
		const mine = await outcome(node.mine());
		// Funded between the two, as a test may do.
		const unfunded = await send(node, POOR, 0);
		await rq(node, 'evm_setBalance', POOR.address, '0x' + ETHER.toString(16));
		await node.mine();
		// Never funded: `mine()` says it.
		await send(node, C, 0, SINK, 21_000n, 100n * ETHER);
		return {
			mine,
			funded: await minedIn(node, unfunded),
			poor: await outcome(node.mine()),
		};
	} finally {
		await node.dispose();
	}
}

async function reloadChecks(makeEngine: EngineFactory | undefined) {
	const db = `queued-${Math.random()}`;
	const persistence = () => createIndexedDBPersistence({db});
	const node = await nodeWith(makeEngine, 'interval', {
		persistence: persistence(),
	});
	const headOf = async (n: SlimNode) =>
		(await rq(n, 'eth_getBlockByNumber', 'latest', false)).hash as string;
	let head: string;
	let hash: string;
	try {
		await send(node, B, 9);
		// Runs the queue to look for the money, which must leave nothing in the log.
		await failure(send(node, POOR, 0));
		await send(node, C, 0, POOR.address, 21_000n, ETHER);
		await send(node, POOR, 0);
		hash = await send(node, A, 0);
		await rq(node, 'evm_mine');
		head = await headOf(node);
	} finally {
		await node.dispose();
	}
	const again = await nodeWith(makeEngine, 'interval', {
		persistence: persistence(),
	});
	try {
		return {
			sameHead: (await headOf(again)) === head,
			mined: await minedIn(again, hash),
		};
	} finally {
		await again.dispose();
	}
}

export async function runQueuedTransactionChecks(
	opts: {makeEngine?: EngineFactory} = {},
) {
	const m = opts.makeEngine;
	const probe = await nodeWith(m, 'manual');
	const engineId = probe.engine.id;
	await probe.dispose();
	return {
		engineId,
		estimate: await estimateChecks(m),
		interval: await intervalChecks(m),
		refused: await refusedChecks(m),
		affordable: await affordableChecks(m),
		value: await valueChecks(m),
		sync: await syncChecks(m),
		snapshot: await snapshotChecks(m),
		manual: await manualChecks(m),
		reload: await reloadChecks(m),
	};
}
