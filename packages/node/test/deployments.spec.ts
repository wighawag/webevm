/** The names rocketh's records give the log, from a folder as rocketh writes it. */
import {test, expect} from '@playwright/test';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	encodeAbiParameters,
	encodeErrorResult,
	encodeEventTopics,
	encodeFunctionData,
	parseAbi,
} from 'viem';
import {rockethDeployments} from '../src/deployments.js';
import {formatEntry, type TransactionEntry} from '../src/entries.js';
import {createContractDecoder} from '@rocketh/core';

const REGISTRY = `0x${'aa'.repeat(20)}` as const;
const VAULT = `0x${'bb'.repeat(20)}` as const;
const USER = `0x${'11'.repeat(20)}` as const;
const GENESIS = `0x${'42'.repeat(32)}`;

const registry = parseAbi([
	'function setMessage(string message)',
	'event MessageChanged(address indexed user, string message)',
	'error InvalidMessage(string message)',
]);
const proxy = parseAbi(['event Upgraded(address indexed implementation)']);
const vault = parseAbi(['error Locked(uint256 until)']);

let dir: string;
test.beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'webevm-node-records-'));
});
test.afterEach(() => rmSync(dir, {recursive: true, force: true}));

const write = (file: string, content: unknown) =>
	writeFileSync(
		join(dir, file),
		typeof content === 'string' ? content : JSON.stringify(content),
	);

async function hookOn(folder = dir) {
	const source = rockethDeployments(folder);
	if (typeof source !== 'function') throw new Error('it is a function');
	const hook = await source({
		chainId: 31337,
		request: async () => ({hash: GENESIS}),
	});
	const contracts = () => Promise.resolve(hook.contracts!());
	return {
		contracts,
		names: async () => (await contracts()).map(({name}) => name),
	};
}

test('reads the records of this chain, again when they change', async () => {
	const {contracts, names} = await hookOn();
	expect(await names()).toEqual([]);
	write('.chain', {chainId: '31337', genesisHash: GENESIS});
	write('.pending_transactions.json', []);
	write('Registry.json', {address: REGISTRY, abi: registry});
	expect(await names()).toEqual(['Registry']);
	expect(await contracts()).toBe(await contracts());

	write('Vault.json', {address: VAULT, abi: vault});
	write('Broken.json', '{"address": "0x');
	write('notes.json', {hello: 1});
	expect(await names()).toEqual(['Registry', 'Vault']);
	expect(await contracts()).toBe(await contracts());
	write('Broken.json', {address: USER, abi: []});
	expect(await names()).toEqual(['Broken', 'Registry', 'Vault']);
	rmSync(join(dir, 'Broken.json'));
	expect(await names()).toEqual(['Registry', 'Vault']);
});

test('ignores the records of another chain, until the deploy on this one', async () => {
	write('.chain', {chainId: '31337', genesisHash: `0x${'43'.repeat(32)}`});
	write('Registry.json', {address: REGISTRY, abi: registry});
	const {names} = await hookOn();
	expect(await names()).toEqual([]);
	write('.chain', {chainId: '31337', genesisHash: GENESIS});
	expect(await names()).toEqual(['Registry']);
});

test('a folder that is not there yet has no contract', async () => {
	const folder = join(dir, 'localhost');
	const {names} = await hookOn(folder);
	expect(await names()).toEqual([]);
	mkdirSync(folder);
	dir = folder;
	write('.chain', {genesisHash: GENESIS});
	write('Registry.json', {address: REGISTRY, abi: registry});
	expect(await names()).toEqual(['Registry']);
	dir = join(folder, '..');
});

test('an entry reads with names: the call, the events, the errors', () => {
	const decoder = createContractDecoder([
		{name: 'Registry_Proxy', address: REGISTRY, abi: proxy},
		{name: 'Registry', address: REGISTRY, abi: registry},
		{name: 'Vault', address: VAULT, abi: vault},
	]);
	const input = encodeFunctionData({
		abi: registry,
		functionName: 'setMessage',
		args: ['hello'],
	});
	const entry: TransactionEntry = {
		kind: 'transaction',
		hash: '0x01',
		blockNumber: 12,
		from: USER,
		to: REGISTRY,
		contractAddress: null,
		input,
		value: 0n,
		gas: 60000n,
		gasUsed: 45000n,
		reverted: false,
		logs: [
			{
				address: REGISTRY,
				topics: encodeEventTopics({
					abi: registry,
					eventName: 'MessageChanged',
					args: {user: USER},
				}) as `0x${string}`[],
				data: encodeAbiParameters([{type: 'string'}], ['hello']),
			},
			{address: USER, topics: ['0x01'], data: '0x'},
		],
		consoleLogs: [],
	};
	expect(formatEntry(entry, decoder).lines).toEqual([
		`from ${USER}`,
		'Registry.setMessage("hello")',
		'gas used 45000 of 60000',
		`Registry emitted MessageChanged(user: ${USER}, message: "hello")`,
	]);

	// The error of the vault, which the registry called.
	const revertData = encodeErrorResult({
		abi: vault,
		errorName: 'Locked',
		args: [9n],
	});
	const failed = {...entry, reverted: true, revertData, logs: []};
	expect(formatEntry(failed, decoder).lines.at(-1)).toBe(
		'reverted with Locked(9)',
	);
	const call = {to: REGISTRY, data: input};
	const error = {code: 3, message: 'execution reverted', data: revertData};
	expect(
		formatEntry(
			{kind: 'call', method: 'eth_estimateGas', call, error, consoleLogs: []},
			decoder,
		),
	).toEqual({
		title: 'FAILED eth_estimateGas Registry.setMessage("hello")',
		lines: ['reverted with Locked(9)'],
	});
	expect(
		formatEntry(
			{
				kind: 'refused',
				method: 'eth_sendTransaction',
				call,
				error: {code: 3, message: 'x', data: '0x99999999'},
			},
			decoder,
		).lines,
	).toEqual(['x', 'data: 0x99999999']);
});
