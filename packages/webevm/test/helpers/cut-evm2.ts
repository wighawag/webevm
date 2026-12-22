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
import {createNode} from 'webevm';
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
				secondNode: await refusal(() => createNode({engine})),
			},
			timings: [],
			errors: [],
			env: captureEnv(),
		};
	},
};

export default cut;
