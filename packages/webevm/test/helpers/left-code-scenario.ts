/**
 * Chains that make an account lose its code: a contract destroyed in the transaction that
 * made it, and an EIP-7702 delegation that is removed (ADR 0026). Shared by the page of
 * ../left-code.spec.ts and by docs/spikes/code-left-by-a-destroyed-contract, which plays it
 * on webevm 0.18.0 to make a fixture.
 */
import {getContractAddress} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Hex = `0x${string}`;
export type Ask = (method: string, ...params: unknown[]) => Promise<any>;

export const [player, delegator] = ['11', '22'].map((byte) =>
	privateKeyToAccount(`0x${byte.repeat(32)}`),
);
const at = (n: string) => `0x${n.padStart(40, '0')}` as Hex;
const FACTORY = at('fac7');
const READER = at('4ead');
const HASHER = at('4a54');
export const PLAIN = at('5555');
const ZERO = `0x${'0'.repeat(64)}` as Hex;
/** Answers 42, or destroys itself when it is given data. */
const CHILD_INIT =
	'60108060095f395ff3' + '3615600757' + '33ff5b602a5f5260205ff3';
export const CHILD = getContractAddress({
	opcode: 'CREATE2',
	from: FACTORY,
	salt: ZERO,
	bytecode: `0x${CHILD_INIT}`,
}).toLowerCase() as Hex;
export const DELEGATOR = delegator.address.toLowerCase() as Hex;

export const leftCodeOptions = {
	chainId: 31337,
	hardfork: 'prague' as const,
	genesisTimestamp: 1n,
	blockEnv: {timestamp: 9n},
	initialBalances: {
		[player.address]: 10n ** 21n,
		[delegator.address]: 10n ** 20n,
	},
};

/** What each step does. The names are the fixture's. */
export function stepsOf(ask: Ask) {
	const send = async (more: object) =>
		ask(
			'eth_sendRawTransactionSync',
			await player.signTransaction({
				chainId: 31337,
				type: 'eip1559',
				nonce: Number(
					await ask('eth_getTransactionCount', player.address, 'latest'),
				),
				gas: 500_000n,
				maxFeePerGas: 3n * 10n ** 9n,
				...more,
			} as any),
		);
	const delegate = async (address: Hex) =>
		send({
			type: 'eip7702',
			to: PLAIN,
			authorizationList: [
				await delegator.signAuthorization({
					chainId: 31337,
					address,
					nonce: Number(
						await ask('eth_getTransactionCount', delegator.address, 'latest'),
					),
				}),
			],
		});
	const steps: Record<string, () => Promise<unknown>> = {
		'set up': async () => {
			// makes the child, then calls it with a byte: it is destroyed in this transaction
			await ask(
				'evm_setCode',
				FACTORY,
				`0x7f${CHILD_INIT.padEnd(64, '0')}5f525f60195f5ff5505f5f60015f5f73${CHILD.slice(2)}5af15000`,
			);
			await ask('evm_setCode', HASHER, `0x73${DELEGATOR.slice(2)}3f5f5500`);
			// stores the code hash of the address it is given, and what a call of it answers
			await ask(
				'evm_setCode',
				READER,
				'0x5f35803f5f5560205f5f5f5f855af1505f5160015500',
			);
		},
		'make and destroy': () => send({to: FACTORY}),
		'delegate and take it back': async () => {
			await delegate(READER);
			await delegate(at('0'));
		},
		'a transfer': () => send({to: PLAIN, value: 1n}),
		// what it stores is the only trace of it: the receipt is the same either way
		'store the code hash of the delegator': () => send({to: HASHER}),
		'look at the child': () =>
			send({to: READER, data: `0x${CHILD.slice(2).padStart(64, '0')}`}),
		'look at the delegator': () =>
			send({to: READER, data: `0x${DELEGATOR.slice(2).padStart(64, '0')}`}),
	};
	return async (...names: string[]) => {
		for (const name of names) await steps[name]();
	};
}

/** The delegator's code at each of the first blocks: a delegation, then none. */
export const pastOf = async (ask: Ask): Promise<string[]> => [
	await ask('eth_getCode', DELEGATOR, '0x0'),
	await ask('eth_getCode', DELEGATOR, '0x1'),
	// 0.18 answers the delegation here too, on evm2
	await ask('eth_call', {to: DELEGATOR}, '0x1'),
];

/** A log adapter in memory, that writes a base dump after `compactEvery` records. */
export function store(
	saved: any = {base: null, records: []},
	compactEvery = 1e9,
) {
	const held = structuredClone(saved);
	return {
		held,
		writes: 0,
		compactEvery,
		compactWhenIdle: false as const,
		async loadLog() {
			return held.base === null && held.records.length === 0
				? null
				: structuredClone(held);
		},
		async appendLog(records: any[]) {
			this.writes++;
			held.records.push(...structuredClone(records));
		},
		async compactLog(base: any, covers: number) {
			this.writes++;
			held.base = structuredClone(base);
			held.covers = covers;
			held.records = held.records.filter((r: any) => r.seq > covers);
		},
	};
}

/** The hash of no code, which ends the RLP of an account without any. */
export const NO_CODE =
	'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

/** What a player has: each account with its code, storage, blocks and receipts. */
export function seenIn(dump: any): string {
	const sorted = (o: object) =>
		Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1));
	return JSON.stringify([
		sorted(dump.accounts).map(([a, rlp]) => [
			a,
			rlp,
			(rlp as string).endsWith(NO_CODE) ? '0x' : dump.code[a],
		]),
		sorted(dump.storage)
			.filter(([a]) => a in dump.accounts)
			.map(([a, slots]) => [a, sorted(slots)]),
		dump.blocks.map((b: any) => [b.hash, b.stateRoot]),
		sorted(dump.receipts),
	]);
}
