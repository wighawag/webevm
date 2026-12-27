/** The page of ../debug-trace.spec.ts. */
import {
	captureEnv,
	type CodeUnderTest,
	type RunResult,
} from 'playwright-browser-harness/contract';
import evm2 from 'evm2-wasm/evm2.wasm';
import revm from 'revm-wasm/revm.wasm';
import {createEvm2Engine} from '../../src/evm2.js';
import {createRevmEngine} from '../../src/revm.js';
import {createWorkerNode} from '../../src/worker-client.js';
import {runDebugTrace, type TraceTestWorld} from './debug-trace.js';
import {runDebugTraceSafety} from './debug-trace-safety.js';

const ENGINES: Record<string, TraceTestWorld['makeEngine']> = {
	default: async () => undefined,
	revm: () => createRevmEngine({wasm: revm}),
	evm2: () => createEvm2Engine({wasm: evm2}),
};

/* eslint-disable @typescript-eslint/no-explicit-any */
async function throughWorker(workerUrl: string) {
	const options = {stateHistory: {blocks: 4}} as const;
	const refused = await createWorkerNode({
		worker: new Worker(workerUrl),
		...options,
		debugTrace: (() => {}) as never,
	}).catch((e) => e.message as string);
	const node = await createWorkerNode({
		worker: new Worker(workerUrl),
		...options,
	});
	const ask = (method: string, ...params: unknown[]) =>
		node.request({method, params}) as Promise<any>;
	const to = `0x${'a1'.padStart(40, '0')}`;
	await ask('evm_setCode', to, '0x60015f5260205ff3');
	const steps = await ask('debug_traceCall', {to}, 'latest', {
		enableMemory: true,
	});
	const unknown = await ask(
		'debug_traceTransaction',
		`0x${'0'.repeat(64)}`,
	).catch((e) => ({
		name: e.constructor.name,
		code: e.code,
		message: e.message,
	}));
	await node.dispose();
	return {refused, last: steps.structLogs.at(-1), unknown};
}

const cut: CodeUnderTest = {
	name: 'webevm/debug-trace',

	async run(ctx): Promise<RunResult> {
		const errors: string[] = [];
		const results: Record<string, unknown> = {};
		try {
			const {engine, fixture, workerUrl, seeds} = ctx.params as any;
			const world = {makeEngine: ENGINES[engine], evm2};
			results.debugTrace = seeds
				? await runDebugTraceSafety(world, {seeds, workerUrl})
				: workerUrl
					? await throughWorker(workerUrl)
					: await runDebugTrace(world, fixture);
		} catch (e) {
			errors.push(String((e as Error)?.stack ?? e));
		}
		return {results, timings: [], errors, env: captureEnv()};
	},
};
export default cut;
