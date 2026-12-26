/**
 * transaction-fields.ts: what `eth_getTransactionByHash` and a block with full
 * transactions say of a transaction, beside where it is.
 *
 * THE CHECK IS THE HASH. Each answer is formatted by viem, serialised again from its own
 * fields and hashed: every field the signature covers, and the signature, must be right
 * for the hash to come out. It is what a client that verifies or forwards one does, and
 * ethers stops on an answer without `r`.
 *
 * For every type the node takes, waiting and mined, and for what an impersonated sender
 * is given; and for a chain an earlier release saved, whose records never had these
 * fields.
 *
 * ENGINE-PARAMETERISED: test/transaction-fields.spec.ts runs it on the default engine,
 * test/revm-transaction-fields.spec.ts on a wasm one.
 */
import {createNode} from '../../src/node.js';
import type {SerializedState, SlimNode} from '../../src/types.js';
import {
	formatTransaction,
	keccak256,
	serializeTransaction,
	type Hex,
	type RpcTransaction,
	type TransactionSerializable,
} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import release0100Dump from '../fixtures/dump-0.10.0.json' with {type: 'json'};
import type {EngineFactory} from './conformance.js';
import {BASE_FEE, CHAIN_ID} from './post-state.js';

const A = privateKeyToAccount(`0x${'a1'.padStart(64, '0')}`);
const SINK = '0x0000000000000000000000000000000000000111';
const IMPERSONATED = '0x0000000000000000000000000000000000000888';
const ACCESS_LIST = [
	{address: SINK, storageKeys: [`0x${'7'.padStart(64, '0')}`]},
] as const;

const rq = <T = any>(node: SlimNode, method: string, ...params: unknown[]) =>
	node.request({method, params}) as Promise<T>;

/** The hash of what the answer says, from its fields alone. */
function hashOf(answer: RpcTransaction): Hex {
	const t = formatTransaction(answer) as any;
	const {r, s, v, yParity, chainId} = t;
	const {gasPrice, maxFeePerGas, maxPriorityFeePerGas, ...rest} = t;
	const word = (hex: Hex) => `0x${hex.slice(2).padStart(64, '0')}` as Hex;
	return keccak256(
		serializeTransaction(
			{
				...rest,
				// viem names no chain for a legacy one before EIP-155.
				...(chainId === undefined ? {} : {chainId}),
				data: t.input,
				to: t.to ?? undefined,
				...(t.type === 'legacy' || t.type === 'eip2930'
					? {gasPrice}
					: {maxFeePerGas, maxPriorityFeePerGas}),
				...(t.authorizationList && {
					authorizationList: t.authorizationList.map((a: any) => ({
						...a,
						chainId: Number(a.chainId),
						nonce: Number(a.nonce),
						yParity: Number(a.yParity),
						r: word(a.r),
						s: word(a.s),
					})),
				}),
			} as TransactionSerializable,
			{r: word(r), s: word(s), v, yParity},
		),
	);
}

async function transactions() {
	const base = {to: SINK, value: 1n, gas: 60_000n} as const;
	const price = {gasPrice: 3n * BASE_FEE};
	const fees = {maxFeePerGas: 3n * BASE_FEE, maxPriorityFeePerGas: 5n};
	const signed = {
		legacy: await A.signTransaction({
			...base,
			...price,
			type: 'legacy',
			nonce: 0,
			chainId: CHAIN_ID,
		}),
		beforeEip155: await A.signTransaction({
			...base,
			...price,
			type: 'legacy',
			nonce: 1,
		}),
		accessList: await A.signTransaction({
			...base,
			...price,
			type: 'eip2930',
			nonce: 2,
			chainId: CHAIN_ID,
			accessList: ACCESS_LIST,
		}),
		feeMarket: await A.signTransaction({
			...base,
			...fees,
			type: 'eip1559',
			nonce: 3,
			chainId: CHAIN_ID,
			accessList: ACCESS_LIST,
		}),
		creation: await A.signTransaction({
			...fees,
			gas: 100_000n,
			data: '0x60015ff3',
			type: 'eip1559',
			nonce: 4,
			chainId: CHAIN_ID,
		}),
		setCode: await A.signTransaction({
			...base,
			...fees,
			gas: 100_000n,
			type: 'eip7702',
			nonce: 5,
			chainId: CHAIN_ID,
			authorizationList: [
				await A.signAuthorization({
					address: SINK,
					chainId: CHAIN_ID,
					nonce: 77,
				}),
			],
		}),
	};
	// `r` and `s` with leading zeros, and a signature nobody made.
	const madeUp = {
		...base,
		...fees,
		type: 'eip1559',
		nonce: 0,
		chainId: CHAIN_ID,
	} as const;
	const word = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
	const impersonated = serializeTransaction(madeUp, {
		r: word(0x888),
		s: word(1),
		yParity: 0,
	});
	return {signed, impersonated};
}

export async function runTransactionFieldChecks(
	opts: {makeEngine?: EngineFactory} = {},
) {
	const engine = async () =>
		opts.makeEngine ? await opts.makeEngine() : undefined;
	const node = await createNode({
		chainId: CHAIN_ID,
		miningConfig: {type: 'manual'},
		senderMode: 'trusted',
		initialBalances: {[A.address]: 10n ** 20n, [IMPERSONATED]: 10n ** 20n},
		engine: await engine(),
	});
	const out: Record<string, any> = {engineId: node.engine.id};
	try {
		const {signed, impersonated} = await transactions();
		const hashes: Record<string, string> = {};
		for (const [name, raw] of Object.entries(signed))
			hashes[name] = await rq(node, 'eth_sendRawTransaction', raw);
		hashes.impersonated = await rq(
			node,
			'evm_sendRawTransactionAs',
			impersonated,
			IMPERSONATED,
		);
		const read = async () => {
			const answers: Record<string, any> = {};
			for (const [name, hash] of Object.entries(hashes)) {
				const answer = await rq(node, 'eth_getTransactionByHash', hash);
				answers[name] = {answer, same: hashOf(answer) === hash};
			}
			return answers;
		};
		out.waiting = await read();
		await node.mine();
		out.mined = await read();
		const block = await rq(node, 'eth_getBlockByNumber', 'latest', true);
		out.inBlock = block.transactions;
		out.effective = {};
		for (const [name, hash] of Object.entries(hashes))
			out.effective[name] = (
				await rq(node, 'eth_getTransactionReceipt', hash)
			).effectiveGasPrice;
	} finally {
		await node.dispose();
	}

	// A chain webevm 0.10.0 saved, and the same loaded by a node of another chain id,
	// which `loadState` allows.
	const saved = release0100Dump as unknown as SerializedState;
	out.saved = [];
	for (const chainId of [saved.chainId, 1337]) {
		const old = await createNode({
			chainId,
			hardfork: saved.hardfork as 'cancun',
			engine: await engine(),
		});
		await old.loadState(saved);
		for (const hash of Object.keys(saved.transactions)) {
			const answer = await rq(old, 'eth_getTransactionByHash', hash);
			out.saved.push({
				same: hashOf(answer) === hash,
				paid:
					answer.gasPrice ===
					(await rq(old, 'eth_getTransactionReceipt', hash)).effectiveGasPrice,
			});
		}
		await old.dispose();
	}
	return out;
}
