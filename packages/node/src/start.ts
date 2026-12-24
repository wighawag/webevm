/**
 * start.ts: a node on a port, from its options.
 */
import {randomInt} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createDevNode, DEFAULT_MNEMONIC} from '@webevm/devnode';
import {RpcError} from 'webevm';
import {consoleLog} from 'webevm/console-log';
import {createEvm2Engine} from 'webevm/evm2';
import {formatEntry} from './entries.js';
import type {HookSource, NodeHook} from './hooks.js';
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
		stateHistory: {blocks: STATE_HISTORY_BLOCKS},
		genesisTimestamp: uniqueGenesisTimestamp(),
	});
	const hooks: NodeHook[] = [];
	const answer = withServerMethods((args) =>
		node.request(args as Parameters<typeof node.request>[0]),
	);
	let closed = false;
	const observed = observe(node, answer, async (entry) => {
		if (closed) return;
		const {title, lines} = formatEntry(entry);
		const all = [...lines];
		for (const hook of [...hooks]) {
			try {
				const lines = await within(HOOK_LIMIT_MS, hook.onEntry(entry));
				if (lines === LATE) {
					hooks.splice(hooks.indexOf(hook), 1);
					console.error(
						`webevm-node: a hook did not answer within ${HOOK_LIMIT_MS / 1000} s, and is no longer called`,
					);
				} else all.push(...(lines ?? []));
			} catch (error) {
				console.error('webevm-node: a hook failed:', error);
			}
		}
		print([title, ...all.map((line) => `  ${line}`)].join('\n'));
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
