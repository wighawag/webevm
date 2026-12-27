/**
 * queued-transactions.ts: what a node that does not mine at once makes of the
 * transactions waiting for the next block.
 *
 *   - `estimate`: a gas limit is measured AFTER the queued transactions, as anvil and
 *     Hardhat measure it, since the transaction it is for is mined after them. `latest`
 *     is the head without them. The estimation leaves nothing behind.
 *   - `nextBlock`: with nothing queued too, it is measured in the block that is mined
 *     next: its time, its number, its hashes. A cost that follows the clock is then right.
 *   - `interval`: a transaction that cannot run costs the others nothing. One waits for
 *     an earlier nonce, whichever came first; one that can no longer run is dropped.
 *   - `refused`: what the timer would drop, and can be told when it is sent, is refused
 *     then, in the words automatic mining uses, by every method that sends.
 *   - `affordable`: what is NOT refused, because it can still run: several transactions
 *     that are affordable one by one, and one that a waiting transfer will pay for.
 *   - `waiting`: a transaction is found by its hash before it has a block, and one with
 *     the same sender and nonce replaces it when it pays 10% more.
 *   - `contract`: an impersonated contract sends. The state it leaves is pinned, so it is
 *     the same on every engine.
 *   - `sync`: a caller that waits for its transaction hears why it cannot run.
 *   - `manual`: `mine()` mines what can run too, and what cannot is refused when it is
 *     sent, or waits, or is dropped.
 *   - `reload`: the persistence log holds what was mined, and replays to the same head.
 *
 * ENGINE-PARAMETERISED: test/queued-transactions.spec.ts runs it on the default engine,
 * test/revm-queued-transactions.spec.ts on revm.
 */
import {createIndexedDBPersistence} from '../../src/index.js';
import {createNode} from '../../src/node.js';
import {consoleLog} from '../../src/console-log.js';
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

/** Writes the lowest bit of the block's time, so it costs more every other second. */
const CLOCK = '0x0000000000000000000000000000000000000999';
const CLOCK_CODE = '0x4260011660005500';
/** Reverts with the block it is in, and stores it when it is given data. */
const BLOCK_SEEN = '0x0000000000000000000000000000000000000aaa';
const BLOCK_SEEN_CODE =
	'0x' +
	// time, number, base fee, prevrandao, coinbase, gas limit, hash of the parent
	'425f52436020524860405244606052416080524560a0526001430340' +
	'60c052' +
	// calldatasize ? jump : revert(0, 0xe0); then keccak of it in slot 0
	'36602757' +
	'60e05ffd' +
	'5b60e05f205f5500';

async function nextBlockChecks(makeEngine: EngineFactory | undefined) {
	const out: Record<string, any> = {};
	for (const type of ['auto', 'manual', 'interval'] as const) {
		const node = await nodeWith(makeEngine, type, {
			genesisTimestamp: 1_700_000_000n,
			blockEnv: {
				timestamp: 1_700_000_100n,
				coinbase: SINK,
				prevRandao: `0x${'5'.repeat(64)}`,
				baseFeePerGas: BASE_FEE,
			},
			computeStateRoot: true,
			initialState: {
				[CLOCK]: {code: CLOCK_CODE},
				[BLOCK_SEEN]: {code: BLOCK_SEEN_CODE},
			},
		});
		try {
			const mine = () => rq(node, 'evm_mine');
			const from = A.address;
			/** What the call reverts with, which is the block it ran in. */
			const seen = async (method: string, ...block: unknown[]) =>
				rq(node, method, {from, to: BLOCK_SEEN}, ...block).then(
					() => 'no revert',
					(e) => (e as any).data as string,
				);
			const time = (data: string) => Number(data.slice(0, 66));
			const number = (data: string) => Number('0x' + data.slice(66, 130));
			await mine();
			const root = await node.getStateRoot();
			const plain = await seen('eth_estimateGas');
			await rq(node, 'evm_increaseTime', 7);
			const moved = await seen('eth_estimateGas');
			await rq(node, 'evm_setNextBlockTimestamp', 1_800_000_001);
			const next = {
				default: await seen('eth_estimateGas'),
				pending: await seen('eth_estimateGas', 'pending'),
				filled: await seen('eth_fillTransaction'),
			};
			const head = {
				latest: await seen('eth_estimateGas', 'latest'),
				number: await seen('eth_estimateGas', '0x1'),
				hash: await seen(
					'eth_estimateGas',
					(await rq(node, 'eth_getBlockByNumber', '0x1', false)).hash,
				),
				call: await seen('eth_call'),
				callPending: await seen('eth_call', 'pending'),
			};
			const clock = {
				default: Number(await rq(node, 'eth_estimateGas', {from, to: CLOCK})),
				latest: Number(
					await rq(node, 'eth_estimateGas', {from, to: CLOCK}, 'latest'),
				),
			};
			const untouched = (await node.getStateRoot()) === root;
			// What a revert takes back is not in the next block.
			const id = await rq(node, 'evm_snapshot');
			await rq(node, 'evm_setNextBlockTimestamp', 1_900_000_000);
			await mine();
			await rq(node, 'evm_revert', id);
			const reverted = (await seen('eth_estimateGas')) === next.default;
			// The block that is mined is the one that was seen.
			const raw = await A.signTransaction({
				chainId: CHAIN_ID,
				type: 'eip1559',
				nonce: 0,
				gas: 100_000n,
				maxFeePerGas: BASE_FEE,
				maxPriorityFeePerGas: 0n,
				to: BLOCK_SEEN,
				data: '0x01',
			});
			await rq(node, 'eth_sendRawTransaction', raw);
			if (type !== 'auto') await mine();
			const stored = await rq(
				node,
				'eth_getStorageAt',
				BLOCK_SEEN,
				'0x0',
				'latest',
			);
			// The limit is enough in the block after an even one.
			await rq(node, 'evm_setNextBlockTimestamp', 1_800_000_002);
			await mine();
			await rq(node, 'evm_setNextBlockTimestamp', 1_800_000_003);
			const limit = await rq(node, 'eth_estimateGas', {from, to: CLOCK});
			const hash = await send(node, A, 1, CLOCK, BigInt(limit));
			if (type !== 'auto') await mine();
			const {status} = await rq(node, 'eth_getTransactionReceipt', hash);
			out[type] = {
				times: {plain: time(plain), moved: time(moved)},
				next: Object.values(next).map((data) => [time(data), number(data)]),
				same: new Set(Object.values(next)).size === 1,
				head: Object.values(head).map((data) => [time(data), number(data)]),
				clock,
				untouched,
				reverted,
				mined: stored === keccak256(next.default as `0x${string}`),
				status,
			};
		} finally {
			await node.dispose();
		}
	}
	return out;
}

/** Behaves otherwise once the block's time is over `time`: writes a slot, or reverts. */
const after = (time: number, what: 'writes' | 'reverts') =>
	'0x63' +
	time.toString(16).padStart(8, '0') +
	'4211' +
	(what === 'writes' ? '5f5500' : '600b57005b5f5ffd');

/** `console.log()`, then what CLOCK does. */
const LOUD_CLOCK = '0x0000000000000000000000000000000000000ddd';
const LOUD_CLOCK_CODE =
	'0x6351973ec95f525f5f6004601c73000000000000000000636f6e736f6c652e6c6f675afa50' +
	CLOCK_CODE.slice(2);

/** The clock is the machine's here, as on a node somebody uses. */
async function laterChecks(makeEngine: EngineFactory | undefined) {
	const now = Math.floor(Date.now() / 1000);
	const [WRITES, REVERTS_THEN, WRITES_AFTER_OFFSET] = [0xbbb, 0xccc, 0xeee].map(
		(n) => `0x${n.toString(16).padStart(40, '0')}`,
	);
	const out: Record<string, any> = {};
	for (const type of ['auto', 'manual', 'interval'] as const) {
		const engine = makeEngine ? await makeEngine() : undefined;
		const node = await nodeWith(undefined, type, {
			...(engine && {engine}),
			blockEnv: undefined,
			consoleLog: consoleLog({estimateGas: 'first', onLog: () => {}}),
			initialState: {
				[CLOCK]: {code: CLOCK_CODE},
				[WRITES]: {code: after(now + 1800, 'writes')},
				[REVERTS_THEN]: {code: after(now + 1800, 'reverts')},
				[WRITES_AFTER_OFFSET]: {code: after(now + 9000, 'writes')},
				[LOUD_CLOCK]: {code: LOUD_CLOCK_CODE},
			},
		});
		try {
			const estimate = async (to: string, ...block: unknown[]) =>
				Number(
					await rq(node, 'eth_estimateGas', {from: A.address, to}, ...block),
				);
			let logged = 0;
			node.onConsoleLog(() => logged++);
			// One second of two is odd, so one of the two blocks it allows for is. The
			// request is logged once, whether it is searched for once or twice.
			const everySecond = [await estimate(LOUD_CLOCK)];
			if (type === 'auto')
				for (const wait of [350, 350, 350]) {
					await new Promise((r) => setTimeout(r, wait));
					everySecond.push(await estimate(LOUD_CLOCK));
				}
			out[type] = {
				everySecond,
				writes: await estimate(WRITES),
				writesLatest: await estimate(WRITES, 'latest'),
				reverts: await estimate(REVERTS_THEN),
				logged,
				// Enough now, and too low then: the caller's cap stands.
				capped: Number(
					await rq(node, 'eth_estimateGas', {
						from: A.address,
						to: WRITES,
						gas: '0x7530',
					}),
				),
			};
			// The timer's block is moved by the clock's offset too.
			await rq(node, 'evm_increaseTime', 7200);
			out[type].offset = await estimate(WRITES_AFTER_OFFSET);
			// With its time set, the block is known, and the limit is exact.
			await rq(node, 'evm_setNextBlockTimestamp', (now + 10_000) * 2);
			out[type].set = await estimate(CLOCK);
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
		// All could run when they were sent. The one whose nonce was used since, and the
		// one whose sender lost its balance since, are dropped, for good.
		const fine = await send(node, A, 2);
		const late = await send(node, B, 2);
		const poor = await send(node, C, 1);
		await rq(node, 'evm_setNonce', B.address, '0x3');
		await rq(node, 'evm_setBalance', C.address, '0x1');
		await rq(node, 'evm_mine');
		await rq(node, 'evm_mine');
		return {
			one,
			stillWaiting,
			two,
			dropped: [await minedIn(node, late), await minedIn(node, poor)],
			// The client can ask again: the node says why it cannot run.
			again: await outcome(send(node, C, 1)),
			fine: await minedIn(node, fine),
			sink: Number(await rq(node, 'eth_getBalance', SINK, 'latest')),
			warnings,
			late,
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
/** Holds code, so it may not send what it signed (EIP-3607). */
const CODED = privateKeyToAccount(key(0xe5));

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
			await rq(
				node,
				'evm_setBalance',
				CODED.address,
				'0x' + ETHER.toString(16),
			);
			await rq(node, 'evm_setCode', CODED.address, '0x00');
			await send(node, A, 0);
			if (type !== 'auto') await mine();
			// Something waits, so a sender that cannot pay is looked for in the queue too.
			if (type !== 'auto') await send(node, C, 0);
			const root = await node.getStateRoot();
			const head = await rq(node, 'eth_blockNumber');

			const sends = {
				unfunded: await signed(POOR, 0),
				overItsBalance: await signed(B, 0, SINK, 21_000n, 100n * ETHER),
				replay: await signed(A, 0, SINK, 30_000n),
				contract: await signed(CODED, 0),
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
				contract: CODED,
				legacyBelowBaseFee: B,
				belowBaseFee: B,
			};
			const refused: Record<string, unknown> = {};
			for (const name of Object.keys(sends) as (keyof typeof sends)[]) {
				const raw = sends[name];
				const from = senders[name].address;
				refused[name] = [
					await failure(rq(node, 'eth_sendRawTransaction', raw)),
					await failure(rq(node, 'eth_sendRawTransactionSync', raw)),
					await failure(rq(node, 'evm_sendRawTransactionAs', raw, from)),
					await failure(rq(node, 'evm_sendRawTransactionSyncAs', raw, from)),
				];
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

async function waitingChecks(makeEngine: EngineFactory | undefined) {
	const out: Record<string, any> = {};
	for (const type of ['interval', 'manual'] as const) {
		const node = await nodeWith(makeEngine, type);
		try {
			const mine = () => rq(node, 'evm_mine');
			const at = (hash: string) => rq(node, 'eth_getTransactionByHash', hash);
			/** Nonce `n` of `from`, at `cap` and `tip` in tenths of the base fee. */
			const priced = async (
				from: Account,
				n: number,
				cap: bigint,
				tip: bigint,
				value = 1n,
			) =>
				rq<string>(
					node,
					'eth_sendRawTransaction',
					await from.signTransaction({
						chainId: CHAIN_ID,
						type: 'eip1559',
						nonce: n,
						gas: 21_000n,
						maxFeePerGas: cap,
						maxPriorityFeePerGas: tip,
						to: SINK,
						value,
					}),
				);
			const legacy = async (from: Account, n: number, gasPrice: bigint) =>
				rq<string>(
					node,
					'eth_sendRawTransaction',
					await from.signTransaction({
						chainId: CHAIN_ID,
						type: 'legacy',
						nonce: n,
						gas: 21_000n,
						gasPrice,
						to: SINK,
						value: 1n,
					}),
				);
			const cap = 10n * BASE_FEE;

			// The middle of three, the first of another sender, and one after a gap.
			const three = [
				await priced(A, 0, cap, 15n),
				await priced(A, 1, cap, 15n),
				await priced(A, 2, cap, 15n),
			];
			const price = await legacy(B, 0, cap);
			const gap = await priced(C, 4, cap, 0n);
			const waiting = {
				first: await at(three[0]),
				legacy: await at(price),
				gap: await at(gap),
				receipt: await rq(node, 'eth_getTransactionReceipt', three[0]),
				upper: (await at(three[0].toUpperCase().replace('0X', '0x')))?.hash,
			};
			const count = () =>
				rq(node, 'eth_getTransactionCount', A.address, 'pending');
			const counts = [await count()];
			// 10% of both, rounded up: 16.5 is 17.
			const raised = (11n * cap) / 10n;
			const refused = {
				same: await failure(priced(A, 1, cap, 15n, 2n)),
				oneWei: await failure(priced(A, 1, cap + 1n, 16n)),
				capShort: await failure(priced(A, 1, raised - 1n, 17n)),
				tipShort: await failure(priced(A, 1, raised, 16n)),
				legacyShort: await failure(legacy(B, 0, raised - 1n)),
				// A price is a tip too.
				legacyTip: await failure(priced(B, 0, raised, raised - 1n)),
				unaffordable: await failure(priced(A, 1, raised, 17n, 1000n * ETHER)),
			};
			const kept = (await at(three[1]))?.hash === three[1];
			const id = await rq(node, 'evm_snapshot');
			const middle = await priced(A, 1, raised, 17n, 5n);
			const other = await priced(B, 0, raised, raised);
			const later = await priced(C, 4, raised, 0n);
			counts.push(await count());
			const replaced = {
				first: [await at(three[1]), await at(price), await at(gap)],
				by: [
					(await at(middle))?.value,
					(await at(other))?.type,
					(await at(later))?.nonce,
				],
			};
			// The second replacement is measured against the first.
			const again = await failure(priced(A, 1, raised, 17n, 6n));
			await rq(node, 'evm_revert', id);
			const reverted = [
				(await at(three[1]))?.hash === three[1],
				await at(middle),
			];
			const final = await priced(A, 1, raised, 17n, 5n);
			// Sent again, it is the one that waits, once.
			const twice = (await priced(A, 1, raised, 17n, 5n)) === final;
			await mine();
			const mined = {
				three: [
					await minedIn(node, three[0]),
					await minedIn(node, three[1]),
					await minedIn(node, final),
					await minedIn(node, three[2]),
				],
				value: await rq(node, 'eth_getBalance', SINK, 'latest'),
				block: (await at(final)).blockNumber,
				order: (await rq(node, 'eth_getBlockByNumber', 'latest', false))
					.transactions[1],
			};
			out[type] = {
				hashes: {three, price, gap, final},
				senders: {A: A.address, B: B.address},
				waiting,
				counts,
				refused,
				kept,
				replaced,
				again,
				reverted,
				twice,
				mined,
			};
		} finally {
			await node.dispose();
		}
	}
	out.money = await replacedMoney(makeEngine);
	return out;
}

/** The replacement is paid for by what waits before its place, and by what it frees. */
async function replacedMoney(makeEngine: EngineFactory | undefined) {
	const node = await nodeWith(makeEngine, 'interval');
	try {
		const higher = (nonce: number, value: bigint) =>
			POOR.signTransaction({
				chainId: CHAIN_ID,
				type: 'eip1559',
				nonce,
				gas: 21_000n,
				maxFeePerGas: 2n * BASE_FEE,
				maxPriorityFeePerGas: 0n,
				to: SINK,
				value,
			}).then((raw) => rq<string>(node, 'eth_sendRawTransaction', raw));
		const fee = 21_000n * 2n * BASE_FEE;
		await send(node, A, 0, POOR.address, 21_000n, ETHER);
		await send(node, POOR, 0, SINK, 21_000n, ETHER / 2n);
		const over = await failure(higher(0, ETHER - fee + 1n));
		const whole = await higher(0, ETHER - fee);
		await rq(node, 'evm_mine');
		return {over, whole: await minedIn(node, whole)};
	} finally {
		await node.dispose();
	}
}

/** `slot 0 += 1`, whoever calls. */
const SAFE = '0x0000000000000000000000000000000000000444';
const SAFE_CODE = '0x5f546001015f5500';
/** Calls its caller back, and keeps whether that worked in slot 0. */
const PING = '0x0000000000000000000000000000000000000555';
const PING_CODE = '0x5f5f5f5f5f335af15f5500';
/** Init code of a contract whose code is `0x00`, and one that destroys itself. */
const DEPLOY = '0x60015ff3';
const VANISH = '0x33ff';
/** Reverts at once. */
const REVERTS = '0x0000000000000000000000000000000000000666';
/** Delegates its code to SAFE (EIP-7702). */
const DELEGATED = '0x0000000000000000000000000000000000000777';

async function contractChecks(makeEngine: EngineFactory | undefined) {
	const out: Record<string, any> = {};
	for (const variant of ['cancun', 'osaka', 'coinbase'] as const) {
		const hardfork = variant === 'cancun' ? 'cancun' : 'osaka';
		const db = `contract-${variant}-${Math.random()}`;
		const persistence = () => createIndexedDBPersistence({db});
		const options = {
			hardfork,
			senderMode: 'trusted',
			computeStateRoot: true,
			stateHistory: {blocks: 8},
			genesisTimestamp: 1_700_000_000n,
			initialState: {
				[SAFE]: {code: SAFE_CODE, balance: ETHER, nonce: 1n},
				[PING]: {code: PING_CODE},
				[REVERTS]: {code: '0x5f5ffd'},
				[DELEGATED]: {code: `0xef0100${SAFE.slice(2)}`, balance: ETHER},
			},
			// The sender is paid its own tips.
			...(variant === 'coinbase' && {blockEnv: {coinbase: SAFE}}),
		} as NodeOptions;
		const node = await nodeWith(makeEngine, 'interval', {
			...options,
			persistence: persistence(),
		});
		let head: string;
		try {
			// Signed by a key that is not the contract's: there is none.
			const as = async (
				nonce: number,
				to: string | undefined,
				value = 0n,
				data: `0x${string}` = '0x',
				from = SAFE,
			) =>
				rq<string>(
					node,
					'evm_sendRawTransactionAs',
					await POOR.signTransaction({
						chainId: CHAIN_ID,
						type: 'eip1559',
						nonce,
						gas: 200_000n,
						maxFeePerGas: 2n * BASE_FEE,
						maxPriorityFeePerGas: 3n,
						to: to as `0x${string}` | undefined,
						value,
						data,
					}),
					from,
				);
			const hashes = [
				await as(1, SINK, 7n),
				await as(2, PING),
				await as(3, undefined, 0n, DEPLOY),
				await as(4, undefined, 3n, VANISH),
				await as(5, SAFE, 1n),
				await as(6, REVERTS, 5n),
				await as(0, SINK, 1n, '0x', DELEGATED),
			];
			await rq(node, 'evm_mine');
			const receipts = [];
			for (const hash of hashes)
				receipts.push(await rq(node, 'eth_getTransactionReceipt', hash));
			const slot = (address: string, block = 'latest') =>
				rq(node, 'eth_getStorageAt', address, '0x0', block);
			out[variant] = {
				status: receipts.map((r) => r?.status),
				from: receipts.map((r) => r?.from),
				gasUsed: receipts.map((r) => Number(r?.gasUsed)),
				created: await rq(
					node,
					'eth_getCode',
					receipts[2]?.contractAddress,
					'latest',
				),
				safe: [await slot(SAFE, '0x0'), await slot(SAFE)],
				ping: await slot(PING),
				code: await rq(node, 'eth_getCode', SAFE, 'latest'),
				nonce: await rq(node, 'eth_getTransactionCount', SAFE, 'latest'),
				balance: await rq(node, 'eth_getBalance', SAFE, 'latest'),
				root: await node.getStateRoot(),
			};
			head = (await rq(node, 'eth_getBlockByNumber', 'latest', false)).hash;
		} finally {
			await node.dispose();
		}
		// The log replays it, which judges its sender again.
		const again = await nodeWith(makeEngine, 'interval', {
			...options,
			persistence: persistence(),
		});
		try {
			out[variant].reloaded =
				(await rq(again, 'eth_getBlockByNumber', 'latest', false)).hash ===
				head;
		} finally {
			await again.dispose();
		}
	}
	return out;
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

/** A call that waits for its transaction, when one with its nonce waits already. */
async function syncOverWaiting(node: SlimNode) {
	const at = (cap: bigint) =>
		C.signTransaction({
			chainId: CHAIN_ID,
			type: 'eip1559',
			nonce: 3,
			gas: 21_000n,
			maxFeePerGas: cap,
			maxPriorityFeePerGas: 0n,
			to: SINK,
		});
	const sync = (raw: string) =>
		failure(
			rq(node, 'eth_sendRawTransactionSync', raw).then(
				(receipt: any) => receipt.transactionHash,
			),
		);
	const known = async (hash: string) =>
		(await rq(node, 'eth_getTransactionByHash', hash)) !== null;
	const [raw, higher] = [await at(BASE_FEE), await at(2n * BASE_FEE)];
	const hash = await rq<string>(node, 'eth_sendRawTransaction', raw);
	// Its nonce is ahead, so both calls fail, and what waited is still there.
	const ahead = [await sync(raw), await sync(higher)];
	const kept = [await known(hash), await known(keccak256(higher as any))];
	// Dropped in a block that is then taken back: the reason goes with it.
	await rq(node, 'evm_setNonce', C.address, '0x3');
	const id = await rq(node, 'evm_snapshot');
	const balance = await rq(node, 'eth_getBalance', C.address, 'latest');
	await rq(node, 'evm_setBalance', C.address, '0x1');
	await rq(node, 'evm_mine');
	const dropped = !(await known(hash));
	await rq(node, 'evm_revert', id);
	const back =
		(await rq(node, 'eth_getBalance', C.address, 'latest')) === balance;
	const again = (await sync(raw)).message === hash;
	// Affordable alone, and not after what waits before it: it is dropped, and the one it
	// replaced is mined in the next block.
	const priced = async (nonce: number, value: bigint, cap: bigint) =>
		C.signTransaction({
			chainId: CHAIN_ID,
			type: 'eip1559',
			nonce,
			gas: 21_000n,
			maxFeePerGas: cap,
			maxPriorityFeePerGas: 0n,
			to: SINK,
			value,
		});
	const wait = async (nonce: number, value: bigint) =>
		rq<string>(
			node,
			'eth_sendRawTransaction',
			await priced(nonce, value, BASE_FEE),
		);
	await rq(node, 'evm_setBalance', C.address, '0x' + ETHER.toString(16));
	const half = await wait(4, ETHER / 2n);
	const less = await wait(5, (4n * ETHER) / 10n);
	const more = await sync(await priced(5, (6n * ETHER) / 10n, 2n * BASE_FEE));
	const stays = await known(less);
	await rq(node, 'evm_mine');
	const [first, second] = [
		await minedIn(node, half),
		await minedIn(node, less),
	];
	return {
		over: {
			ahead,
			kept,
			dropped,
			back,
			again,
			more,
			stays,
			next: Number(second) - Number(first),
		},
	};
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
			...(await syncOverWaiting(node)),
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
	const {warn} = console;
	const warned: string[] = [];
	console.warn = (text: string) => warned.push(text);
	try {
		// One waits for a nonce, one is of a sender who spends the money twice.
		const gap = await send(node, A, 1);
		const twice = [
			await send(node, C, 0, SINK, 21_000n, 60n * ETHER),
			await send(node, C, 1, SINK, 21_000n, 60n * ETHER),
		];
		const good = await send(node, B, 0);
		const poor = await outcome(send(node, POOR, 0));
		await node.mine();
		const first = [];
		for (const hash of [gap, ...twice, good])
			first.push(await minedIn(node, hash));
		const known = [];
		for (const hash of [gap, twice[1]])
			known.push((await rq(node, 'eth_getTransactionByHash', hash)) !== null);
		await send(node, A, 0);
		await node.mine();
		return {
			first,
			known,
			filled: await minedIn(node, gap),
			poor,
			warned: warned.length,
			warning: warned[0],
		};
	} finally {
		console.warn = warn;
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
		nextBlock: await nextBlockChecks(m),
		later: await laterChecks(m),
		interval: await intervalChecks(m),
		refused: await refusedChecks(m),
		affordable: await affordableChecks(m),
		value: await valueChecks(m),
		waiting: await waitingChecks(m),
		contract: await contractChecks(m),
		sync: await syncChecks(m),
		snapshot: await snapshotChecks(m),
		manual: await manualChecks(m),
		reload: await reloadChecks(m),
	};
}
