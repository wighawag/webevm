/**
 * cut-evm2.ts: what is specific to `webevm/evm2`, with BOTH artifacts in one
 * page. Everything evm2 shares with revm is the `revm-*.spec.ts` suite, run with
 * `WASM_ENGINE=evm2` (../wasm-engine-under-test.ts).
 *
 * The engines are imported by PACKAGE NAME, which exercises the exports map.
 */
import type {
	CodeUnderTest,
	RunResult,
} from 'playwright-browser-harness/contract';
import {captureEnv} from 'playwright-browser-harness/contract';
import {createNode, type Engine} from 'webevm';
import {createEvm2Engine, EVM2_ENGINE_ID} from 'webevm/evm2';
import {createRevmEngine} from 'webevm/revm';
import evm2Wasm from 'evm2-wasm/evm2.wasm';
import revmWasm from 'revm-wasm/revm.wasm';

/** What `run` threw, or what it returned if it did not. */
async function refusal(run: () => Promise<unknown>): Promise<string> {
	try {
		return `DID NOT THROW: ${String(await run())}`;
	} catch (e) {
		return (e as Error).message;
	}
}

const CALLER = new Uint8Array(20).fill(0x11);
const TARGET = new Uint8Array(20).fill(0x22);
const block = {
	header: {
		number: 1n,
		timestamp: 1n,
		gasLimit: 30_000_000n,
		coinbase: {bytes: new Uint8Array(20)},
		baseFeePerGas: 0n,
		mixHash: new Uint8Array(32),
	},
};
const read = {
	from: {bytes: CALLER},
	to: {bytes: TARGET},
	data: new Uint8Array(),
	value: 0n,
	gasLimit: 100_000n,
	block,
} as never;
const context = (hardfork: string) =>
	({
		common: {hardfork: () => hardfork, chainId: () => 1n},
		stateManager: {},
		getBlockHash: () => undefined,
	}) as never;

/** Every refusal that names its engine, provoked on engines from `make`. */
async function refusals(
	make: () => Promise<Engine>,
): Promise<Record<string, string>> {
	const unbound = await make();
	const bound = await make();
	const node = await createNode({engine: bound});
	const connect = async (hardfork: string) =>
		(await make()).connect!(context(hardfork));
	const readUnaffordable = await bound.call({
		...(read as object),
		value: 1n,
	} as never);
	return {
		refusedFork: await refusal(() => connect('amsterdam')),
		unknownFork: await refusal(() => connect('petersburg')),
		badState: await refusal(() => connect('cancun')),
		unbound: await refusal(() => unbound.call(read)),
		secondNode: await refusal(() => createNode({engine: bound})),
		read: String(readUnaffordable.error),
		// Straight to the engine: the node refuses a wrong nonce before it.
		transact: await refusal(() =>
			bound.transact({
				tx: {to: {bytes: TARGET}, gasLimit: 21_000n, nonce: 5n, gasPrice: 0n},
				sender: {bytes: CALLER},
				block,
			} as never),
		),
		nodeEngineId: node.engine.id,
	};
}

const cut: CodeUnderTest = {
	name: 'webevm/evm2',

	async run(): Promise<RunResult> {
		const engine = await createEvm2Engine({wasm: evm2Wasm});
		const node = await createNode({engine});
		return {
			results: {
				exportedId: EVM2_ENGINE_ID,
				nodeEngineId: node.engine.id,
				evm2GivenRevm: await refusal(() => createEvm2Engine({wasm: revmWasm})),
				revmGivenEvm2: await refusal(() => createRevmEngine({wasm: evm2Wasm})),
				refusals: {
					revm: await refusals(() => createRevmEngine({wasm: revmWasm})),
					evm2: await refusals(() => createEvm2Engine({wasm: evm2Wasm})),
				},
			},
			timings: [],
			errors: [],
			env: captureEnv(),
		};
	},
};

export default cut;
