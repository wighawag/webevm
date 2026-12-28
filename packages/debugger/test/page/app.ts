/** An app with webevm in its page, for the tests: contracts, and moves that fail. */
import {encodeDeployData, encodeFunctionData, getContractAddress} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {createNode} from 'webevm';
import {debugTracer} from 'webevm/debug-trace';
import {openDebugger, type Debugger, type Hex} from '../../src/index.js';
import builds from '../fixtures/builds.json';

/* eslint-disable @typescript-eslint/no-explicit-any */
const player = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const wasm = '/solidity_debug.wasm';

export async function start(
	name: 'plain' | 'optimized' = 'plain',
	hasTracer = true,
) {
	const build = (builds as any)[name];
	const node = await createNode({
		chainId: 31337,
		stateHistory: {blocks: 16},
		initialBalances: {[player.address]: 10n ** 21n},
		...(hasTracer && {
			debugTrace: () =>
				debugTracer({wasm: new URL('/evm2.wasm', location.href)}),
		}),
	});
	const asked: string[] = [];
	const request = ({method, params}: {method: string; params?: any}) => {
		asked.push(method);
		return node.request({method, params}) as Promise<any>;
	};
	let nonce = 0;
	const send = async (to: Hex | undefined, data: Hex) =>
		node.request({
			method: 'eth_sendRawTransaction',
			params: [
				await player.signTransaction({
					chainId: 31337,
					type: 'eip1559',
					nonce: nonce++,
					to,
					data,
					gas: 5_000_000n,
					maxFeePerGas: 2n * 10n ** 9n,
					maxPriorityFeePerGas: 1n,
				}),
			],
		}) as Promise<Hex>;
	const deploy = async (contract: string, args: unknown[] = []) => {
		const code = build.sources.compilations[0].contracts.find(
			(one: any) => one.name === contract,
		).creation.object;
		await send(
			undefined,
			encodeDeployData({
				abi: build.abis[contract],
				bytecode: `0x${code}`,
				args,
			}),
		);
		return getContractAddress({
			from: player.address,
			nonce: BigInt(nonce - 1),
		});
	};
	const vault = await deploy('Vault');
	const game = await deploy('Game', [vault]);
	const places: Record<string, Hex> = {
		Vault: vault,
		Game: await deploy('Proxy', [game]),
		Store: await deploy('Store', [41n]),
	};
	const dataOf = (contract: string, functionName: string, args: unknown[]) =>
		encodeFunctionData({abi: build.abis[contract], functionName, args});
	const transact = (contract: string, functionName: string, args: any[] = []) =>
		send(places[contract], dataOf(contract, functionName, args));
	let open: Debugger | undefined;
	let closed = 0;
	let stopped = 0;
	return {
		asked,
		request,
		transact,
		closed: () => closed,
		stopped: () => stopped,
		places,
		close: () => open?.close(),
		async show(
			subject: {transaction: Hex} | {call: any},
			more: {
				isInline?: boolean;
				hasSources?: boolean;
				wasm?: string;
				/** A text of the source, and another of the same length in its place. */
				change?: [string, string];
				/** What the provider throws. */
				throws?: unknown;
				chainId?: number;
				names?: Record<string, string>;
				/** A method that is never answered. */
				hangs?: string;
				/** The contracts whose source is not given. */
				without?: string[];
			} = {},
		) {
			asked.length = 0;
			open = openDebugger({
				...subject,
				chainId: more.chainId,
				names: more.names,
				request: more.throws
					? () => Promise.reject(more.throws)
					: (args, options) => {
							if (args.method !== more.hangs) return request(args);
							asked.push(args.method);
							options?.signal?.addEventListener('abort', () => stopped++);
							return new Promise(() => {});
						},
				wasm: more.wasm ?? wasm,
				...(more.isInline && {element: document.querySelector('main')!}),
				sources:
					more.hasSources === false
						? undefined
						: async () => {
								const {change, without} = more;
								if (without)
									return {
										...build.sources,
										compilations: build.sources.compilations.map(
											(one: any) => ({
												...one,
												contracts: one.contracts.filter(
													({name}: any) => !without.includes(name),
												),
											}),
										),
									};
								if (!change) return build.sources;
								const [from, to] = change;
								const texts = build.sources.texts.map((text: string) =>
									text.replace(from, to),
								);
								return {...build.sources, texts};
							},
				onClose: () => closed++,
			});
			await open.ready;
		},
		callOf: (contract: string, functionName: string, args: any[] = []) => ({
			from: player.address,
			to: places[contract],
			data: dataOf(contract, functionName, args),
		}),
	};
}

Object.assign(globalThis, {start});
document.body.dataset.ready = 'yes';
