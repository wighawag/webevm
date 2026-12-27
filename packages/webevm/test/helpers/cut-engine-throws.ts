/** The page of ../engine-throws.spec.ts. */
import {
	captureEnv,
	type CodeUnderTest,
	type RunResult,
} from 'playwright-browser-harness/contract';
import evm2 from 'evm2-wasm/evm2.wasm';
import revm from 'revm-wasm/revm.wasm';
import {createEvm2Engine} from '../../src/evm2.js';
import {createRevmEngine} from '../../src/revm.js';
import {runEngineThrows, type EngineThrowsWorld} from './engine-throws.js';

const ENGINES: Record<string, EngineThrowsWorld['makeEngine']> = {
	default: async () => undefined,
	revm: () => createRevmEngine({wasm: revm}),
	evm2: () => createEvm2Engine({wasm: evm2}),
};

const cut: CodeUnderTest = {
	name: 'webevm: an engine that fails',
	async run(ctx): Promise<RunResult> {
		const errors: string[] = [];
		const results: Record<string, unknown> = {};
		try {
			const {engine, seeds, saved} = ctx.params as any;
			results.engineThrows = await runEngineThrows(
				{makeEngine: ENGINES[engine], evm2},
				{seeds, saved},
			);
		} catch (e) {
			errors.push(String((e as Error)?.stack ?? e));
		}
		return {results, timings: [], errors, env: captureEnv()};
	},
};
export default cut;
