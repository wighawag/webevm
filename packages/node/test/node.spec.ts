import {test, expect} from '@playwright/test';
import {
	BaseError,
	createPublicClient,
	createWalletClient,
	FeeCapTooLowError,
	http,
	InsufficientFundsError,
	NonceTooLowError,
	parseEther,
	toFunctionSelector,
} from 'viem';
import {foundry} from 'viem/chains';
import {generatePrivateKey, privateKeyToAccount} from 'viem/accounts';
import {formatEntry} from '../src/entries.js';
import type {
	KnownContract,
	LogEntry,
	NodeHook,
	RunningNode,
	SolidityBuild,
	StartNodeOptions,
} from '../src/index.js';
import {startNode} from '../src/index.js';
import {observe} from '../src/observe.js';
import {
	endless,
	loggingHi,
	loggingHiThenReverting,
	reverting,
	revertingWithNothing,
} from './contracts.js';

/** The first account's, of the mnemonic everyone knows. */
const KEY =
	'0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const running: RunningNode[] = [];
test.afterEach(async () => {
	await Promise.all(running.splice(0).map((node) => node.close()));
});

async function start(options: StartNodeOptions = {}) {
	const entries: LogEntry[] = [];
	const printed: string[] = [];
	const recorder: NodeHook = {onEntry: (entry) => void entries.push(entry)};
	const node = await startNode({
		port: 0,
		print: (text) => printed.push(text),
		...options,
		hooks: [recorder, ...(options.hooks ?? [])],
	});
	running.push(node);
	const transport = http(node.url);
	const chain = {...foundry, id: node.chainId};
	const client = createPublicClient({chain, transport, pollingInterval: 20});
	const wallet = createWalletClient({
		account: privateKeyToAccount(KEY),
		chain,
		transport,
	});
	/** The entries once there are `count` of them. */
	const logged = async (count: number) => {
		await expect.poll(() => entries.length).toBeGreaterThanOrEqual(count);
		expect(entries).toHaveLength(count);
		return entries;
	};
	const deploy = async (data: `0x${string}`) => {
		const hash = await wallet.sendTransaction({data});
		const {contractAddress} = await client.waitForTransactionReceipt({hash});
		return contractAddress!;
	};
	return {node, entries, printed, client, wallet, logged, deploy};
}

const blockZero = (node: RunningNode) =>
	node
		.request({method: 'eth_getBlockByNumber', params: ['0x0', false]})
		.then((block) => (block as {hash: string}).hash);

test('has the accounts of Hardhat, funded', async () => {
	const {node, client} = await start();
	expect(node.accounts).toHaveLength(20);
	// anvil's first, and the eleventh, which only Hardhat has
	expect(node.accounts[0]).toBe('0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266');
	expect(node.accounts[10]).toBe('0xbcd4042de499d14e55001ccbb24a551f3b954096');
	expect(await client.getBalance({address: node.accounts[19]})).toBe(
		parseEther('10000'),
	);
	expect(await client.getChainId()).toBe(31337);
});

test('each start is another chain, whose head is dated now', async () => {
	const {node, client} = await start();
	const other = await start();
	expect(await blockZero(node)).not.toBe(await blockZero(other.node));
	const {timestamp} = await client.getBlock();
	expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(5);
});

test('mines on an interval, and keeps the state of past blocks', async () => {
	const {client, wallet, node} = await start({blockTime: 0.05});
	const address = node.accounts[1];
	const before = await client.getBlockNumber({cacheTime: 0});
	const hash = await wallet.sendTransaction({to: address, value: 5n});
	await client.waitForTransactionReceipt({hash});
	await expect
		.poll(() => client.getBlockNumber({cacheTime: 0}))
		.toBeGreaterThan(before + 3n);
	expect(await client.getBalance({address, blockNumber: before})).toBe(
		parseEther('10000'),
	);
	expect(await client.getBalance({address})).toBe(parseEther('10000') + 5n);
});

/** The viem error, of the types a client tells apart, that `send` fails with. */
async function refusal(send: Promise<unknown>) {
	const error = await send.then(
		() => undefined,
		(e: unknown) => e,
	);
	if (!(error instanceof BaseError)) return error ?? 'accepted';
	for (const type of [
		InsufficientFundsError,
		NonceTooLowError,
		FeeCapTooLowError,
	])
		if (error.walk((e) => e instanceof type)) return type.name;
	return error;
}

for (const [name, blockTime] of [
	['at once', undefined],
	['on an interval', 3600],
] as const)
	test(`refuses what cannot be mined when it is sent, mining ${name}`, async () => {
		const {client, wallet, node, entries} = await start({blockTime});
		const poor = privateKeyToAccount(generatePrivateKey());
		const to = node.accounts[1];
		const transfer = {
			to,
			value: 1n,
			gas: 21_000n,
			maxFeePerGas: 2_000_000_000n,
			maxPriorityFeePerGas: 0n,
		};
		const signing = createWalletClient({
			account: poor,
			chain: wallet.chain,
			transport: http(node.url),
		});
		const unfunded = createWalletClient({
			account: poor.address,
			chain: wallet.chain,
			transport: http(node.url),
		});
		await client.request({
			method: 'hardhat_impersonateAccount',
			params: [poor.address],
		} as never);
		const outcomes = [
			// `eth_sendRawTransaction` and `eth_sendRawTransactionSync`
			await refusal(signing.sendTransaction(transfer)),
			await refusal(signing.sendTransactionSync(transfer)),
			// `eth_sendTransaction`, with the gas and without it
			await refusal(unfunded.sendTransaction(transfer)),
			await refusal(unfunded.sendTransaction({to, value: 1n})),
			// a funded account, over what it has
			await refusal(
				wallet.sendTransaction({...transfer, value: parseEther('10000')}),
			),
			await refusal(
				wallet.sendTransaction({...transfer, maxFeePerGas: 1n, nonce: 0}),
			),
		];
		expect(outcomes).toEqual([
			...Array(5).fill('InsufficientFundsError'),
			'FeeCapTooLowError',
		]);
		const hash = await wallet.sendTransaction(transfer);
		await node.request({method: 'evm_mine', params: []});
		await client.waitForTransactionReceipt({hash});
		expect(
			await refusal(wallet.sendTransaction({...transfer, value: 2n, nonce: 0})),
		).toBe('NonceTooLowError');
		// The log says each of them too.
		await expect
			.poll(() => entries.filter(({kind}) => kind === 'refused').length)
			.toBe(7);
	});

test('a waiting transaction is found, and can be cancelled with a higher fee', async () => {
	const {client, wallet, node} = await start({blockTime: 3600});
	const mine = () => node.request({method: 'evm_mine', params: []});
	const to = node.accounts[1];
	const fees = {maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n};
	const hash = await wallet.sendTransaction({to, value: 5n, nonce: 0, ...fees});
	expect(await client.getTransaction({hash})).toMatchObject({
		blockHash: null,
		blockNumber: null,
		transactionIndex: null,
		value: 5n,
	});
	const replacements: string[] = [];
	const receipt = client.waitForTransactionReceipt({
		hash,
		onReplaced: ({reason}) => replacements.push(reason),
	});
	const cancel = (percent: bigint) =>
		wallet.sendTransaction({
			to: wallet.account.address,
			value: 0n,
			nonce: 0,
			maxFeePerGas: (fees.maxFeePerGas * percent) / 100n,
			maxPriorityFeePerGas: (fees.maxPriorityFeePerGas * percent) / 100n,
		});
	await expect(cancel(109n)).rejects.toThrow(
		'replacement transaction underpriced',
	);
	const cancelled = await cancel(110n);
	await expect(client.getTransaction({hash})).rejects.toThrow('not be found');
	await mine();
	expect((await receipt).transactionHash).toBe(cancelled);
	expect(replacements).toEqual(['cancelled']);
	expect(await client.getBalance({address: to})).toBe(parseEther('10000'));
});

test('an impersonated contract sends', async () => {
	const {client, node, deploy} = await start();
	const contract = await deploy(loggingHi);
	const rpc = (method: string, ...params: unknown[]) =>
		node.request({method, params});
	const send = () =>
		rpc('eth_sendTransaction', {from: contract, to: node.accounts[1]});
	await rpc('hardhat_setBalance', contract, '0xde0b6b3a7640000');
	await expect(send()).rejects.toThrow('impersonate');
	await rpc('hardhat_impersonateAccount', contract);
	const hash = (await send()) as `0x${string}`;
	expect(await client.waitForTransactionReceipt({hash})).toMatchObject({
		from: contract,
		status: 'success',
	});
	// Deploying it used the nonce 0 of its creator, and its own starts at 1.
	expect(await client.getTransactionCount({address: contract})).toBe(2);
});

test('traces what was mined, and what an estimate fails with', async () => {
	const {node, wallet, client, deploy, printed} = await start();
	const to = await deploy(reverting);
	const hash = await wallet.sendTransaction({to, gas: 100_000n});
	const {gasUsed} = await client.waitForTransactionReceipt({hash});
	const ask = (method: string, ...params: unknown[]) =>
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		client.request({method, params} as any) as Promise<any>;
	const {gas, failed, returnValue, structLogs} = await ask(
		'debug_traceTransaction',
		hash,
		{},
	);
	expect({gas, failed, returnValue}).toEqual({
		gas: Number(gasUsed),
		failed: true,
		returnValue: '0xdeadbeef',
	});
	expect(structLogs.at(-1).op).toBe('REVERT');
	const call = {from: node.accounts[0], to};
	await expect(ask('eth_estimateGas', call)).rejects.toThrow(/reverted/);
	expect(
		await ask('debug_traceCall', call, 'pending', {tracer: 'callTracer'}),
	).toMatchObject({error: 'execution reverted', output: '0xdeadbeef'});
	expect(
		await ask('debug_traceTransaction', hash, {
			tracer: 'webevmRecordingTracer',
		}),
	).toMatchObject({
		steps: structLogs.length,
		format: 7,
		events: expect.stringMatching(/^0x([0-9a-f]{2})+$/),
	});
	expect(printed.join()).not.toContain('is not supported');
});

test('says what it is, and that it has no subscriptions', async () => {
	const {client, printed, logged} = await start();
	const ask = (method: string, params: unknown[] = []) =>
		client.request({method, params} as never) as Promise<unknown>;
	expect(await ask('web3_clientVersion')).toMatch(/^webevm-node\/\d/);
	await expect(ask('eth_subscribe', ['newHeads'])).rejects.toThrow('WebSocket');
	await expect(ask('eth_newFilter', [{}])).rejects.toMatchObject({
		code: -32601,
	});
	await expect(ask('eth_newFilter', [{}])).rejects.toMatchObject({
		code: -32601,
	});
	expect(await logged(2)).toEqual([
		{kind: 'unsupported', method: 'eth_subscribe'},
		{kind: 'unsupported', method: 'eth_newFilter'},
	]);
	expect(printed).toEqual([
		'method eth_subscribe is not supported (reported once)',
		'method eth_newFilter is not supported (reported once)',
	]);
});

test('reports a transaction, with what it wrote to console.log', async () => {
	const {wallet, node, deploy, logged, printed} = await start();
	const address = await deploy(loggingHi);
	const hash = await wallet.sendTransaction({
		to: address,
		data: '0xaabbccdd',
		value: 0n,
		gas: 100_000n,
	});
	const [creation, call] = await logged(2);
	expect(creation).toMatchObject({
		kind: 'transaction',
		to: null,
		contractAddress: address,
		reverted: false,
	});
	expect(call).toMatchObject({
		kind: 'transaction',
		hash,
		blockNumber: 3,
		from: node.accounts[0],
		to: address,
		input: '0xaabbccdd',
		gas: 100_000n,
		reverted: false,
		consoleLogs: ['hi'],
	});
	expect(call).not.toHaveProperty('revertData');
	await expect.poll(() => printed.length).toBe(2);
	const gasUsed = (call as {gasUsed: bigint}).gasUsed;
	expect(printed[1]).toBe(
		[
			`transaction ${hash} in block 3`,
			`  from ${node.accounts[0]}`,
			`  to ${address} (function 0xaabbccdd)`,
			`  gas used ${gasUsed} of 100000`,
			`  console.log: hi`,
		].join('\n'),
	);
});

test('reports a mined failure with what it reverted with', async () => {
	const {wallet, deploy, logged} = await start();
	const failing: `0x${string}`[] = [];
	for (const code of [
		reverting,
		revertingWithNothing,
		endless,
		loggingHiThenReverting,
	])
		failing.push(await deploy(code));
	for (const to of failing) await wallet.sendTransaction({to, gas: 100_000n});
	const entries = (await logged(8)).slice(4);
	const last = (entry: LogEntry) => formatEntry(entry).lines.slice(4 - 1);
	expect(entries.map((e) => (e as {reverted: boolean}).reverted)).toEqual([
		true,
		true,
		true,
		true,
	]);
	expect(last(entries[0])).toEqual(['reverted with 0xdeadbeef']);
	expect(last(entries[1])).toEqual(['reverted with no data']);
	expect(last(entries[2])).toEqual([
		'reverted with no data, having used nearly all its gas: probably out of gas',
	]);
	// Written once, though the node ran it twice to find the data.
	expect(last(entries[3])).toEqual([
		'reverted with 0xdeadbeef',
		'console.log: hi',
	]);
	expect(formatEntry(entries[0]).title).toContain('FAILED transaction');
});

test('reports the calls that fail or write, and no other', async () => {
	const {client, node, deploy, logged} = await start();
	const quiet = node.accounts[1];
	const writes = await deploy(loggingHi);
	const fails = await deploy(reverting);
	const failsToo = await deploy(loggingHiThenReverting);
	await client.call({to: quiet});
	await Promise.all([
		client.call({to: writes}),
		expect(client.call({to: fails})).rejects.toThrow(),
		expect(client.call({to: failsToo})).rejects.toThrow(),
	]);
	await expect(
		client.estimateGas({to: fails, account: quiet}),
	).rejects.toThrow();
	// The three calls were sent at once, so they may arrive in any order.
	const order = [writes, fails, failsToo];
	const calls = (
		(await logged(7)).slice(3) as Extract<LogEntry, {kind: 'call'}>[]
	).sort(
		(a, b) =>
			a.method.localeCompare(b.method) ||
			order.indexOf(a.call.to!) - order.indexOf(b.call.to!),
	);
	expect(
		calls.map((c) => [c.method, c.call.to, c.error?.data, c.consoleLogs]),
	).toEqual([
		['eth_call', writes, undefined, ['hi']],
		['eth_call', fails, '0xdeadbeef', []],
		['eth_call', failsToo, '0xdeadbeef', ['hi']],
		['eth_estimateGas', fails, '0xdeadbeef', []],
	]);
	expect(formatEntry(calls[1]).title).toBe(`FAILED eth_call to ${fails}`);
});

test('reports a transaction it refuses, sent by the node or signed', async () => {
	const {wallet, node, logged} = await start();
	const [from, to] = node.accounts;
	const signed = await wallet.signTransaction({
		to,
		gas: 30_000_000n,
		nonce: 0,
		maxFeePerGas: 10n ** 10n,
	});
	const send = (method: string, params: unknown[]) =>
		expect(node.request({method, params})).rejects.toThrow(
			'gas limit too high',
		);
	await send('eth_sendRawTransaction', [signed]);
	await send('eth_sendTransaction', [{from, to, gas: '0x1c9c380'}]);
	const [raw, sent] = await logged(2);
	expect(raw).toMatchObject({
		kind: 'refused',
		method: 'eth_sendRawTransaction',
	});
	expect(raw).not.toHaveProperty('call');
	expect(sent).toMatchObject({kind: 'refused', call: {from, to}});
	expect(formatEntry(sent).title).toBe(`REFUSED eth_sendTransaction to ${to}`);
	expect(formatEntry(sent).lines[0]).toContain('gas limit too high');
});

test('a hook adds lines, may ask the node, and cannot break it', async () => {
	const asked: unknown[] = [];
	const errors: unknown[] = [];
	const {error} = console;
	console.error = (...args) => errors.push(args);
	try {
		const {wallet, node, deploy, logged, printed} = await start({
			hooks: [
				{
					onEntry() {
						throw new Error('broken');
					},
				},
				async ({chainId, request}) => ({
					async onEntry(entry) {
						if (entry.kind !== 'transaction' || !entry.to) return;
						// a call that writes to console.log, which nobody but the hook asked for
						asked.push(
							await request({
								method: 'eth_call',
								params: [{to: entry.to}, 'latest'],
							}),
						);
						return [`seen on ${chainId}`];
					},
				}),
			],
		});
		const address = await deploy(loggingHi);
		await wallet.sendTransaction({to: address});
		await logged(2);
		await expect.poll(() => printed.length).toBe(2);
		expect(printed[1].split('\n').at(-1)).toBe('  seen on 31337');
		expect(asked).toEqual(['0x']);
		await node.close();
		running.splice(0);
		expect(printed).toHaveLength(2);
		expect(errors).toHaveLength(2);
	} finally {
		console.error = error;
	}
});

test('a slow log keeps what a revert took away', async () => {
	const {node, deploy, logged} = await start({
		hooks: [{onEntry: () => new Promise((r) => setTimeout(r, 60))}],
	});
	const [from] = node.accounts;
	const to = await deploy(loggingHiThenReverting);
	const ask = (method: string, ...params: unknown[]) =>
		node.request({method, params});
	const send = () => ask('eth_sendTransaction', {from, to, gas: '0x186a0'});
	const snapshot = await ask('evm_snapshot');
	const first = await send();
	await new Promise((r) => setTimeout(r, 20)); // less than the hook takes
	await ask('evm_revert', snapshot);
	expect(await send()).toBe(first); // the same transaction, so the same hash
	const [, ...sent] = await logged(3);
	for (const entry of sent)
		expect(entry).toMatchObject({
			hash: first,
			revertData: '0xdeadbeef',
			consoleLogs: ['hi'],
		});
});

test('answers in the order of the requests, as the node alone does', async () => {
	const {node} = await start();
	const ask = (method: string, params: unknown[] = []) =>
		node.request({method, params});
	const to = node.accounts[1];
	const probe = '0x0000000000000000000000000000000000005714';
	// NUMBER, returned as a word
	await ask('evm_setCode', [probe, '0x435f5260205ff3']);
	const call = () => ask('eth_call', [{to: probe}, 'latest']).then(Number);
	const [before, , between, , after] = await Promise.all([
		call(),
		ask('evm_mine'),
		call(),
		ask('eth_sendTransaction', [{from: to, to}]).then(() => ask('evm_mine')),
		call(),
	]);
	expect([before, between]).toEqual([1, 2]);
	expect(after).toBeGreaterThanOrEqual(2);
});

/** A contract of one line, whose code is all `revert` on it. */
function buildOf(creation: `0x${string}`, content: string): SolidityBuild {
	const code = (object: string) => ({
		object,
		sourceMap: `${content.indexOf('revert')}:8:0:-;;`,
		variable: [],
	});
	const runtime = creation.slice(2 + 20);
	const contract = {
		name: 'Refuser',
		creation: code(creation),
		deployed: code(`0x${runtime}`),
		methodIdentifiers: {'no()': 'aabbccdd'},
		hasReceive: false,
		hasFallback: false,
		payable: new Set<string>(),
		errors: {},
		compiledWith: 'no-optimizer' as const,
		source: () => ({path: 'src/Refuser.sol', content}),
	};
	return {candidates: () => [contract]};
}

test('says where in the source a call failed, and why, to the log only', async () => {
	const content =
		'contract Refuser {\n  function no() external { revert(); }\n}';
	let asked = 0;
	const {node, wallet, deploy, printed, logged} = await start({
		hooks: [
			{
				solidityBuild() {
					asked++;
					return buildOf(revertingWithNothing, content);
				},
			},
		],
	});
	const to = await deploy(revertingWithNothing);
	expect(asked).toBe(0);
	const reply = await fetch(node.url, {
		method: 'POST',
		headers: {'content-type': 'application/json'},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'eth_call',
			params: [{to, data: '0xaabbccdd'}, 'latest'],
		}),
	});
	expect(await reply.json()).toEqual({
		jsonrpc: '2.0',
		id: 1,
		error: {code: 3, message: 'execution reverted', data: '0x'},
	});
	// one with data costs the least a transaction may, whatever it ran: nothing tells that the second run is the same
	await wallet.sendTransaction({to, data: '0xaabbccdd', gas: 100_000n});
	await wallet.sendTransaction({to, gas: 100_000n});
	const [, call, cheap, mined] = await logged(4);
	expect(call).toHaveProperty('trace');
	expect(cheap).not.toHaveProperty('trace');
	expect(mined).toHaveProperty('trace');
	await expect.poll(() => printed.length).toBe(4);
	const at = '  at Refuser.no (src/Refuser.sol:2:28)';
	expect(printed[1].split('\n').slice(1)).toEqual([
		'  execution reverted',
		'  reason: a revert without a reason',
		at,
	]);
	expect(printed[2].split('\n').slice(4)).toEqual(['  reverted with no data']);
	expect(printed[3]).toContain('Refuser has no receive or fallback function');
});

test('a transaction that used all its gas is said to have run out, and no more', async () => {
	const {wallet, deploy, logged, printed} = await start();
	// SSTORE(0, 1), which a call given all of the limit has the gas for, then REVERT(28, 4)
	const to = await deploy(
		'0x6011600a5f3960115ff360015f5563deadbeef5f526004601cfd',
	);
	await wallet.sendTransaction({to, gas: 100_000n});
	await wallet.sendTransaction({to, gas: 43_110n});
	await expect.poll(() => printed.length).toBe(3);
	expect(printed[1]).toContain('reverted with 0xdeadbeef');
	expect(printed[2]).toContain('gas used 43110 of 43110');
	expect(printed[2]).toContain('reverted with no data, having used nearly all');
	const [, reverted, spent] = await logged(3);
	expect(reverted).toHaveProperty('trace');
	expect(spent).not.toHaveProperty('trace');
});

test('what fails only with more gas than the transaction had is not its reason', async () => {
	const {wallet, deploy, printed} = await start();
	// SSTORE(0, 1), then REVERT(28, 4)
	const inner = await deploy(
		'0x6011600a5f3960115ff360015f5563deadbeef5f526004601cfd',
	);
	// calls it with all but 1/64 of its gas, and passes on what it fails with
	const outer = await deploy(
		`0x6026600a5f3960265ff35f5f5f5f5f73${inner.slice(2)}5af1503d5f5f3e3d5ffd`,
	);
	await wallet.sendTransaction({to: outer, gas: 60_000n});
	await wallet.sendTransaction({to: outer, gas: 45_000n});
	await expect.poll(() => printed.length).toBe(4);
	expect(printed[2]).toContain('reverted with 0xdeadbeef');
	// the inner call ran out, and the outer one had some left
	expect(printed[3]).not.toContain('gas used 45000 of');
	expect(printed[3]).not.toContain('0xdeadbeef');
	expect(printed[3]).toContain('reverted with no data');
});

test('a reason is kept when the limit is just what the data is charged', async () => {
	const {wallet, deploy, printed} = await start();
	const to = await deploy(reverting);
	const data = `0x${'11'.repeat(3000)}` as const;
	await wallet.sendTransaction({to, data, gas: 141_000n});
	await expect.poll(() => printed.length).toBe(2);
	expect(printed[1]).toContain('gas used 141000 of 141000');
	expect(printed[1]).toContain('reverted with 0xdeadbeef');
});

test('a reason is kept when an access list left the transaction just enough gas', async () => {
	const {wallet, deploy, printed} = await start();
	// reads slots 0 and 1, then REVERT(28, 4). The list makes the reads 4,000 cheaper, in the transaction only.
	const to = await deploy(
		'0x6013600a5f3960135ff35f54506001545063deadbeef5f526004601cfd',
	);
	const slot = (n: number) => `0x${String(n).padStart(64, '0')}` as const;
	await wallet.sendTransaction({
		to,
		gas: 28_000n,
		accessList: [{address: to, storageKeys: [slot(0), slot(1)]}],
	});
	await expect.poll(() => printed.length).toBe(2);
	expect(printed[1]).toContain('FAILED transaction');
	expect(printed[1]).not.toContain('gas used 28000 of');
	expect(printed[1]).toContain('reverted with 0xdeadbeef');
});

test('no reason is given when nothing tells whether the gas ran out', async () => {
	const {wallet, deploy, printed} = await start();
	const deploying = (code: string) => {
		const size = (code.length / 2).toString(16).padStart(2, '0');
		return `0x60${size}600a5f3960${size}5ff3${code}` as const;
	};
	const digits = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
	// writes ten slots, then REVERT(28, 4)
	const inner = await deploy(
		deploying(
			`${digits.map((n) => `6001600${n}55`).join('')}63deadbeef5f526004601cfd`,
		),
	);
	// calls it, reads slots 0 to 5, and passes on what it failed with
	const reads = digits.slice(0, 6).map((n) => `600${n}5450`);
	const outer = await deploy(
		deploying(
			`5f5f5f5f5f73${inner.slice(2)}5af150${reads.join('')}3d5f5f3e3d5ffd`,
		),
	);
	const storageKeys = digits
		.slice(0, 6)
		.map((n) => `0x${String(n).padStart(64, '0')}` as const);
	// The inner call runs out, and the outer one has enough left for its reads, which the list makes
	// cheaper. The second run has not: it runs out altogether, as it would had nothing run out before.
	await wallet.sendTransaction({
		to: outer,
		gas: 258_000n,
		accessList: [{address: outer, storageKeys}],
	});
	await expect.poll(() => printed.length).toBe(3);
	expect(printed[2]).toContain('FAILED transaction');
	expect(printed[2]).not.toContain('gas used 258000 of');
	expect(printed[2]).not.toContain('0xdeadbeef');
	expect(printed[2]).not.toContain('probably out of gas');
	expect(printed[2]).toContain('reverted, for a reason that was not found');
});

test('no reason is given that only comes from the second run having less gas', async () => {
	const {wallet, deploy, printed} = await start();
	const deploying = (code: string) => {
		const size = (code.length / 2).toString(16).padStart(2, '0');
		return `0x60${size}600a5f3960${size}5ff3${code}` as const;
	};
	// writes a slot, and succeeds
	const inner = await deploy(deploying('60015f5500'));
	// reads slots 0 to 5 and calls it. Reverts with 0xbad00bad when the call failed, else 0xdeadbeef.
	const reads = [0, 1, 2, 3, 4, 5].map((n) => `600${n}5450`).join('');
	const call = `5f5f5f5f5f73${inner.slice(2)}5af1`;
	const at = (reads.length + call.length) / 2 + 3 + 12;
	const outer = await deploy(
		deploying(
			`${reads}${call}60${at.toString(16)}5763bad00bad5f526004601cfd5b63deadbeef5f526004601cfd`,
		),
	);
	const storageKeys = [0, 1, 2, 3, 4, 5].map(
		(n) => `0x${String(n).padStart(64, '0')}` as const,
	);
	await wallet.sendTransaction({
		to: outer,
		gas: 70_000n,
		accessList: [{address: outer, storageKeys}],
	});
	await expect.poll(() => printed.length).toBe(3);
	expect(printed[2]).toContain('FAILED transaction');
	expect(printed[2]).not.toContain('0xbad00bad');
	// with plenty of gas the two runs agree
	await wallet.sendTransaction({
		to: outer,
		gas: 200_000n,
		accessList: [{address: outer, storageKeys}],
	});
	await expect.poll(() => printed.length).toBe(4);
	expect(printed[3]).toContain('reverted with 0xdeadbeef');
});

test('a second run that something else stops does not hide the reason', async () => {
	let mined = (_: {hash: string}) => {};
	const calls: string[] = [];
	const tx = {
		hash: '0x1',
		from: '0x2',
		to: '0x3',
		input: '0x',
		value: '0x0',
		gas: '0x9c40',
	};
	const entries: LogEntry[] = [];
	const {settled} = observe(
		{
			onNewHead: (listener: any) => ((mined = listener), () => {}),
			onConsoleLog: () => () => {},
		} as any,
		async ({method, params}: any) => {
			if (method === 'eth_getBlockByHash')
				return {number: '0x1', hash: '0x4', transactions: [tx]};
			if (method === 'eth_getTransactionReceipt')
				return {
					status: '0x0',
					gasUsed: '0x7530',
					contractAddress: null,
					logs: [],
				};
			calls.push(params[0].gas);
			if (calls.length > 1)
				throw Object.assign(new Error('header not found'), {code: -32000});
			throw Object.assign(new Error('execution reverted'), {
				code: 3,
				data: '0xdeadbeef',
				trace: {
					frames: [{failure: 'revert', gasUsed: 10_000n}],
					framesDropped: 0,
					intrinsicGas: 21_000n,
					gasUsed: 31_000n,
				},
			});
		},
		async (entry) => void entries.push(entry),
	);
	mined({hash: '0x4'});
	await settled();
	expect(calls).toEqual(['0x9c40', '0x4a38']);
	expect(entries[0]).toMatchObject({revertData: '0xdeadbeef'});
	expect(entries[0]).not.toHaveProperty('trace');
});

test('what a run with more gas fails with is not the reason, though it used as much', async () => {
	let mined = (_: {hash: string}) => {};
	const calls: string[] = [];
	const tx = {
		hash: '0x1',
		from: '0x2',
		to: '0x3',
		input: '0x',
		value: '0x0',
		gas: '0x9c40',
	};
	const entries: LogEntry[] = [];
	const {settled} = observe(
		{
			onNewHead: (listener: any) => ((mined = listener), () => {}),
			onConsoleLog: () => () => {},
		} as any,
		async ({method, params}: any) => {
			if (method === 'eth_getBlockByHash')
				return {number: '0x1', hash: '0x4', transactions: [tx]};
			if (method === 'eth_getTransactionReceipt')
				return {
					status: '0x0',
					gasUsed: '0x7530',
					contractAddress: null,
					logs: [],
				};
			calls.push(params[0].gas);
			// both used what the receipt says: only the second had the gas of the transaction
			throw Object.assign(new Error('execution reverted'), {
				code: 3,
				data: calls.length > 1 ? '0xdeadbeef' : '0xbad00bad',
				trace: {
					frames: [{failure: 'revert', gasUsed: 9_000n}],
					framesDropped: 0,
					intrinsicGas: 21_000n,
					gasUsed: 30_000n,
				},
			});
		},
		async (entry) => void entries.push(entry),
	);
	mined({hash: '0x4'});
	await settled();
	expect(calls).toEqual(['0x9c40', '0x4a38']);
	expect(entries[0]).toMatchObject({revertData: '0xdeadbeef'});
	expect(entries[0]).toHaveProperty('trace');
});

test('a broken build costs no line of the others', async () => {
	const content = 'contract Refuser { function no() external { revert(); } }';
	const {client, deploy, printed} = await start({
		hooks: [
			{
				solidityBuild: () => ({
					candidates() {
						throw new Error('broken');
					},
				}),
			},
			{solidityBuild: () => buildOf(revertingWithNothing, content)},
		],
	});
	const to = await deploy(revertingWithNothing);
	await expect(client.call({to, data: '0xaabbccdd'})).rejects.toThrow();
	await expect.poll(() => printed.length).toBe(2);
	expect(printed[1]).toContain('at Refuser.no (src/Refuser.sol:1:');
});

test('a hook that gives no build, or a broken one, costs no reason', async () => {
	const asked = [0, 0];
	const {client, deploy, printed, entries} = await start({
		hooks: [
			{solidityBuild: () => (asked[0]++, {}) as SolidityBuild},
			{
				solidityBuild: () => {
					asked[1]++;
					return {
						candidates() {
							throw new Error('broken');
						},
					};
				},
			},
		],
	});
	const to = await deploy(endless);
	for (let i = 0; i < 2; i++)
		await expect(client.call({to, gas: 50_000n})).rejects.toThrow();
	await expect.poll(() => printed.length).toBe(3);
	expect(printed[1]).toContain('ran out of gas');
	expect(printed[2]).toContain('ran out of gas');
	expect(asked).toEqual([1, 1]);
	// a hook may serialize what it is given
	expect(JSON.parse(JSON.stringify(entries[1]))).not.toHaveProperty('trace');
});

test('a hook whose build fails is asked no more, and costs no entry', async () => {
	let asked = 0;
	const {client, deploy, printed} = await start({
		hooks: [
			{
				solidityBuild() {
					asked++;
					throw new Error('no build');
				},
			},
		],
	});
	const to = await deploy(reverting);
	for (let i = 0; i < 2; i++) await expect(client.call({to})).rejects.toThrow();
	await expect.poll(() => printed.length).toBe(3);
	expect(printed[2]).toContain('data: 0xdeadbeef');
	expect(asked).toBe(1);
});

test('a hook that never answers is dropped, and does not hold a close', async () => {
	test.setTimeout(20_000);
	const errors: string[] = [];
	const {error} = console;
	console.error = (text) => errors.push(text);
	try {
		let calls = 0;
		const options: StartNodeOptions = {
			hooks: [
				{
					onEntry() {
						calls++;
						return new Promise(() => {});
					},
				},
			],
		};
		const {node, printed} = await start(options);
		await expect(node.request({method: 'a'})).rejects.toThrow();
		await expect(node.request({method: 'b'})).rejects.toThrow();
		await expect.poll(() => printed.length, {timeout: 8_000}).toBe(2);
		expect(calls).toBe(1);
		expect(errors).toEqual([expect.stringContaining('did not answer')]);

		const other = await start(options);
		await expect(other.node.request({method: 'a'})).rejects.toThrow();
		const begun = Date.now();
		await other.node.close();
		expect(Date.now() - begun).toBeLessThan(3_000);
	} finally {
		console.error = error;
	}
});

test('names what the hooks know, and waits a moment for a new contract', async () => {
	const abi = [
		{
			type: 'function',
			name: 'poke',
			stateMutability: 'nonpayable',
			inputs: [],
			outputs: [],
		},
		{type: 'error', name: 'collided', inputs: []},
	] as const;
	let known: KnownContract[] = [];
	const {node, deploy, printed, logged} = await start({
		hooks: [{contracts: () => known}],
	});
	const [from] = node.accounts;
	const send = (to: string, data: string) =>
		node.request({
			method: 'eth_sendTransaction',
			params: [{from, to, data, gas: '0x186a0'}],
		});
	const quiet = await deploy(loggingHi);
	setTimeout(() => (known = [{name: 'Quiet', address: quiet, abi}]), 200);
	const poke = toFunctionSelector('poke()');
	await send(quiet, poke);
	await send(quiet, '0x12345678');
	await expect.poll(() => printed.length).toBe(3);
	expect(printed[0]).toContain(`\n  created Quiet (${quiet})\n`);
	expect(printed[1]).toContain('\n  Quiet.poke()\n');
	expect(printed[2]).toContain(
		`\n  to Quiet (${quiet}) (function 0x12345678)\n`,
	);

	// Nobody ever names these: the log goes on, all of it two seconds late and no more.
	const begun = Date.now();
	const stranger = await deploy(reverting);
	for (let i = 0; i < 5; i++) await send(stranger, poke);
	await expect.poll(() => printed.length).toBe(9);
	expect(Date.now() - begun).toBeLessThan(3500);
	expect(printed[8]).toContain(`\n  to ${stranger} (function ${poke})\n`);
	await logged(9);
});

test('a hook whose contracts fail is told once, and asked no more', async () => {
	const errors: unknown[] = [];
	const {error} = console;
	console.error = (...args) => errors.push(args);
	try {
		const {deploy, printed} = await start({
			hooks: [
				{
					contracts() {
						throw new Error('broken');
					},
				},
			],
		});
		await deploy(loggingHi);
		await deploy(loggingHi);
		await expect.poll(() => printed.length).toBe(2);
		expect(errors).toHaveLength(2);
	} finally {
		console.error = error;
	}
});

test('a contract with no address yet costs no entry, nor does a call to no address', async () => {
	const {node, deploy, printed} = await start({
		hooks: [
			{
				contracts: () => [
					{name: 'Later', address: undefined, abi: []} as never,
				],
			},
		],
	});
	await deploy(loggingHi);
	await expect(
		node.request({
			method: 'eth_sendTransaction',
			params: [{from: node.accounts[0], to: 123}],
		}),
	).rejects.toThrow();
	await expect.poll(() => printed.length).toBe(2);
	expect(printed[1]).toContain('REFUSED eth_sendTransaction to 123');
});

test('closing prints the entry that waits for a name', async () => {
	const {node, deploy, printed} = await start({hooks: [{contracts: () => []}]});
	await deploy(loggingHi);
	expect(printed).toEqual([]);
	const begun = Date.now();
	await node.close();
	expect(Date.now() - begun).toBeLessThan(900);
	expect(printed).toHaveLength(1);
});

test('a hook whose contracts never come is dropped', async () => {
	const errors: unknown[] = [];
	const {error} = console;
	console.error = (...args) => errors.push(args);
	try {
		const {deploy, printed} = await start({
			hooks: [{contracts: () => new Promise<never>(() => {})}],
		});
		await deploy(loggingHi);
		await expect.poll(() => printed.length, {timeout: 8_000}).toBe(1);
		expect(String(errors[0])).toContain('did not answer within 5 s');
	} finally {
		console.error = error;
	}
});

test('no control character reaches the terminal', async () => {
	const {node, printed} = await start();
	const method = 'a\u001b[2J\u009b2J';
	await expect(node.request({method})).rejects.toThrow();
	await expect.poll(() => printed.length).toBe(1);
	expect(printed[0]).toContain('method a\\u001b[2J\\u009b2J is not');
});

test('refuses options it cannot use, by name', async () => {
	for (const [options, message] of [
		[{port: 70_000}, 'the port must be'],
		[{chainId: 0}, 'the chain id must be'],
		[{accounts: 1.5}, 'the number of accounts must be'],
		[{blockTime: 0}, 'the block time must be'],
		[{blockTime: 3_000_000}, 'the block time must be'],
		[{mnemonic: 'not a mnemonic'}, 'mnemonic'],
	] as const)
		await expect(startNode(options)).rejects.toThrow(message);
});
