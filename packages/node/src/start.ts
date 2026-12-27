/**
 * start.ts: a node on a port, from its options.
 */
import {randomInt} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import type {ContractDecoder, KnownContract} from '@rocketh/core';
import type {SolidityBuild} from '@rocketh/core/solidity-trace';
import {createDevNode, DEFAULT_MNEMONIC} from '@webevm/devnode';
import {RpcError} from 'webevm';
import {consoleLog} from 'webevm/console-log';
import {createEvm2Engine} from 'webevm/evm2';
import {traceFailures} from 'webevm/trace-failures';
import {formatEntry, type Explanation, type LogEntry} from './entries.js';
import type {HookSource, NodeHook} from './hooks.js';
import {decoderFor} from './names.js';
import {observe} from './observe.js';
import {serveJsonRpc, type RequestFunction} from './server.js';

export interface StartNodeOptions {
	/** Default 8545. 0 takes a free port. */
	port?: number;
	/** Default `127.0.0.1`: this machine only. */
	host?: string;
	/** Default 31337. */
	chainId?: number;
	/** Seconds between two blocks. By default each transaction is mined at once. */
	blockTime?: number;
	/** How many funded accounts. Default 20, as Hardhat. The first ten are anvil's. */
	accounts?: number;
	/** What the accounts come from. Default: the test mnemonic of anvil and Hardhat. */
	mnemonic?: string;
	hooks?: readonly HookSource[];
	/** Where the log goes. Default `console.log`. */
	print?: (text: string) => void;
}

export interface RunningNode {
	readonly url: string;
	readonly port: number;
	readonly chainId: number;
	readonly accounts: readonly `0x${string}`[];
	/** The node, without the port. */
	request: RequestFunction;
	close(): Promise<void>;
}

const {version} = createRequire(import.meta.url)('../package.json') as {
	version: string;
};
export {version};

export const DEFAULT_PORT = 8545;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_CHAIN_ID = 31337;
export const DEFAULT_ACCOUNTS = 20;

/**
 * How many blocks keep a readable state. MetaMask asks for a balance at the block it
 * last saw rather than at `latest`, so a node with none of them fails it.
 */
const STATE_HISTORY_BLOCKS = 256;

/** Five times what webevm allows by default, which is for a browser's tab: about 2 million steps. */
const MAX_TRACE_ITEMS = 40_000_000;

const TEN_YEARS_IN_SECONDS = 315_360_000;

/**
 * A date no other start picks, so that block 0's hash tells two chains apart: wallets,
 * purgatory and rocketh all use it to see that a node restarted. The current time does
 * not do it, since it counts seconds.
 */
const uniqueGenesisTimestamp = () =>
	BigInt(Math.floor(Date.now() / 1000) - randomInt(TEN_YEARS_IN_SECONDS));

function checked(name: string, value: number, min: number, max: number) {
	if (!Number.isSafeInteger(value) || value < min || value > max)
		throw new Error(
			`${name} must be a whole number from ${min} to ${max}, got ${value}`,
		);
	return value;
}

/** `setInterval` runs at once for a delay it cannot hold, so a longer one is refused. */
const LONGEST_BLOCK_TIME = 2_147_483;

function miningConfigOf(blockTime: number | undefined) {
	if (blockTime === undefined) return {type: 'auto'} as const;
	const intervalMs = Math.round(blockTime * 1000);
	if (!(intervalMs >= 1 && blockTime <= LONGEST_BLOCK_TIME))
		throw new Error(
			`the block time must be a number of seconds from 0.001 to ${LONGEST_BLOCK_TIME}, got ${blockTime}`,
		);
	return {type: 'interval', intervalMs} as const;
}

/** How long the log waits for a hook. */
const HOOK_LIMIT_MS = 5000;
/** How long `close` waits for the log. */
const CLOSE_LIMIT_MS = 1000;

const LATE = Symbol('late');

/** What `work` gives, or `LATE` once `ms` have passed. */
async function within<T>(
	ms: number,
	work: T,
): Promise<Awaited<T> | typeof LATE> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<typeof LATE>((resolve) => {
				timer = setTimeout(() => resolve(LATE), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Contracts and web pages choose some of the text (`console.log`, a method's name), so no control
 * character but a tab or a line's end reaches the terminal.
 */
const printable = (text: string) =>
	text.replace(
		/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
	);

/** The answers that are the server's, in front of the node's. */
function withServerMethods(request: RequestFunction): RequestFunction {
	return async (args) => {
		switch (args.method) {
			case 'web3_clientVersion':
				return `webevm-node/${version}`;
			case 'eth_subscribe':
			case 'eth_unsubscribe':
				// webevm gives an id for `newHeads`, and over HTTP nothing would follow.
				throw new RpcError(
					-32601,
					`${args.method} needs a WebSocket, which this node does not serve: poll eth_blockNumber or eth_getLogs instead`,
				);
			default:
				return request(args);
		}
	};
}

/** Start a node and serve it. */
export async function startNode(
	options: StartNodeOptions = {},
): Promise<RunningNode> {
	const {
		host = DEFAULT_HOST,
		mnemonic = DEFAULT_MNEMONIC,
		hooks: hookSources = [],
		print = (text: string) => console.log(text),
	} = options;
	const port = checked('the port', options.port ?? DEFAULT_PORT, 0, 65535);
	const chainId = checked(
		'the chain id',
		options.chainId ?? DEFAULT_CHAIN_ID,
		1,
		Number.MAX_SAFE_INTEGER,
	);
	const count = checked(
		'the number of accounts',
		options.accounts ?? DEFAULT_ACCOUNTS,
		0,
		1000,
	);
	const miningConfig = miningConfigOf(options.blockTime);

	const wasm = await readFile(
		createRequire(import.meta.url).resolve('evm2-wasm/evm2.wasm'),
	);
	const node = await createDevNode({
		chainId,
		engine: await createEvm2Engine({wasm}),
		miningConfig,
		accounts: {mnemonic, count},
		impersonation: true,
		consoleLog: consoleLog({onLog: () => {}}),
		traceFailures: traceFailures(),
		debugTrace: async () =>
			(await import('webevm/debug-trace')).debugTracer({
				wasm,
				maxItems: MAX_TRACE_ITEMS,
			}),
		stateHistory: {blocks: STATE_HISTORY_BLOCKS},
		genesisTimestamp: uniqueGenesisTimestamp(),
	});
	const hooks: NodeHook[] = [];
	const answer = withServerMethods((args) =>
		node.request(args as Parameters<typeof node.request>[0]),
	);
	let closing = false;
	let closed = false;
	/** Hooks whose `contracts` failed: it is asked too often to go on failing. */
	const nameless = new Set<NodeHook>();
	/** What a hook gives, `undefined` when it fails. One that takes too long is dropped. */
	async function ask<T>(
		hook: NodeHook,
		question: (hook: NodeHook) => T,
	): Promise<Awaited<T> | undefined> {
		try {
			const given = await within(HOOK_LIMIT_MS, question(hook));
			if (given !== LATE) return given as Awaited<T>;
			if (closed) return undefined;
			hooks.splice(hooks.indexOf(hook), 1);
			console.error(
				`webevm-node: a hook did not answer within ${HOOK_LIMIT_MS / 1000} s, and is no longer called`,
			);
		} catch (error) {
			if (!closed) console.error('webevm-node: a hook failed:', error);
		}
		return undefined;
	}
	const NO_CONTRACTS: readonly KnownContract[] = [];
	let lists: (readonly KnownContract[])[] = [];
	let contracts = NO_CONTRACTS;
	/** The contracts of every hook, the same array while none of them changed. */
	async function knownContracts() {
		const given: (readonly KnownContract[])[] = [];
		for (const hook of [...hooks])
			if (hook.contracts && !nameless.has(hook)) {
				const list = await ask(hook, (h) => h.contracts!());
				if (closed) return contracts;
				const usable = Array.isArray(list);
				if (!usable) {
					nameless.add(hook);
					console.error(
						'webevm-node: a hook gave no list of contracts, and is no longer asked for them',
					);
				}
				given.push(usable ? list : NO_CONTRACTS);
			}
		if (
			given.length !== lists.length ||
			given.some((list, i) => list !== lists[i])
		) {
			lists = given;
			contracts = given.flat();
		}
		return contracts;
	}
	const buildless = new Set<NodeHook>();
	/** Several builds as one: a contract is looked for in each. */
	async function solidityBuild(): Promise<SolidityBuild | undefined> {
		const builds: {hook: NodeHook; build: SolidityBuild}[] = [];
		for (const hook of [...hooks])
			if (hook.solidityBuild && !buildless.has(hook)) {
				let answered = false;
				const build = await ask(hook, async (h) => {
					const given = await h.solidityBuild!();
					answered = true;
					return given;
				});
				if (!answered) buildless.add(hook);
				else if (typeof build?.candidates === 'function')
					builds.push({hook, build});
				else if (build) {
					buildless.add(hook);
					console.error(
						'webevm-node: a hook gave no Solidity build, and is no longer asked for it',
					);
				}
			}
		if (builds.length === 0) return undefined;
		return {
			*candidates(kind, length) {
				for (const {hook, build} of builds) {
					if (buildless.has(hook)) continue;
					try {
						yield* build.candidates(kind, length);
					} catch (error) {
						buildless.add(hook);
						console.error('webevm-node: a hook failed:', error);
					}
				}
			},
		};
	}
	/** Why and where an entry failed. It says less, or nothing, rather than stop the log. */
	async function explain(
		entry: LogEntry,
		decoder: ContractDecoder,
	): Promise<Explanation | undefined> {
		if (entry.kind === 'unsupported' || !entry.trace) return undefined;
		try {
			const {explainFailure, formatPlaces} =
				await import('@rocketh/core/solidity-trace');
			const {trace} = entry;
			const explainWith = (build: SolidityBuild | undefined) =>
				explainFailure(trace, {
					...(build ? {build} : {}),
					nameOf: (address) => decoder.nameOf(address),
				});
			const build = await solidityBuild();
			let failure: ReturnType<typeof explainWith>;
			try {
				failure = explainWith(build);
			} catch (error) {
				if (!build) throw error;
				failure = explainWith(undefined);
			}
			if (!failure) return undefined;
			const {reason, places} = failure;
			// The contract that was called is in the entry already.
			const isKnown = places.length > 1 || places[0]?.file !== undefined;
			return {
				...(reason ? {reason} : {}),
				places: isKnown ? formatPlaces(places) : [],
			};
		} catch (error) {
			if (!closed)
				console.error('webevm-node: a failure could not be explained:', error);
			return undefined;
		}
	}
	const lastDecoder = {};
	const observed = observe(node, answer, async (entry, madeAt) => {
		if (closed) return;
		const decoder = await decoderFor(
			entry,
			// Nobody can come to know a contract when no hook knows any.
			hooks.some((hook) => hook.contracts && !nameless.has(hook)) ? madeAt : 0,
			knownContracts,
			() => closing,
			lastDecoder,
		);
		if (closed) return;
		const explained = await explain(entry, decoder);
		if (closed) return;
		const {title, lines} = formatEntry(entry, decoder, explained);
		const all = [...lines];
		for (const hook of [...hooks])
			if (hook.onEntry && !closed)
				all.push(...((await ask(hook, (h) => h.onEntry!(entry))) ?? []));
		if (closed) return;
		print(printable([title, ...all.map((line) => `  ${line}`)].join('\n')));
	});
	const {request} = observed;
	const release = async () => {
		observed.stop();
		await node.dispose();
	};
	try {
		// Until a block is mined `latest` is block 0, whose date is years in the past.
		await node.mine();
		for (const source of hookSources)
			hooks.push(
				typeof source === 'function'
					? await source({chainId, request: observed.quietRequest})
					: source,
			);
		const accounts = (await node.request({
			method: 'eth_accounts',
		})) as `0x${string}`[];
		const server = await serveJsonRpc(request, {host, port});
		return {
			url: server.url,
			port: server.port,
			chainId,
			accounts,
			request,
			async close() {
				await server.close();
				closing = true;
				await within(CLOSE_LIMIT_MS, observed.settled());
				closed = true;
				await release();
			},
		};
	} catch (error) {
		await release();
		throw error;
	}
}
