/**
 * revm-trace-failures.spec.ts: `createNode({traceFailures: traceFailures()})`. On
 * evm2 (`pnpm test:evm2`), a read or an estimate that fails rejects with the error
 * it always had, which also carries what ran (`RpcError.trace`), and nothing else
 * about the node changes: the assertions are in ./trace-failures-expected.ts. revm
 * is refused at construction, with a message that names evm2.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {assertTraceFailures} from './trace-failures-expected.js';
import {WASM_ENGINE, wasmEngineBuild} from './wasm-engine-under-test.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut-revm.ts');
const refused = WASM_ENGINE.name === 'revm';

test(`${WASM_ENGINE.name}: ${refused ? 'refused, by name' : 'a failed read says what ran, and nothing else changes'}`, async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: wasmEngineBuild,
	});
	const r = await h.run({
		phase: 'once',
		params: {mode: 'trace-failures', refused},
	});
	expect(r.errors).toEqual([]);
	if (refused) {
		expect(r.results.traceFailures).toMatch(
			/^webevm: the engine 'revm-wasm' cannot record what ran.*"revm does not record frames".*webevm\/evm2 can/s,
		);
	} else {
		const t = r.results.traceFailures as Record<string, unknown>;
		expect(t.engineId).toBe(WASM_ENGINE.id);
		assertTraceFailures(t);
	}
	await h.dispose();
});

test('the trace crosses from a Worker, however large', async ({page}) => {
	test.skip(refused, 'revm has no trace');
	const h = await mountHarness(page, {
		cut,
		worker: resolve(here, './helpers/trace-failures-worker.ts'),
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: wasmEngineBuild,
	});
	const workerUrl = new URL('worker.js', h.serverUrl).href;
	const r = await h.run({
		phase: 'once',
		params: {mode: 'trace-failures', workerUrl},
	});
	expect(r.errors).toEqual([]);
	const {small, large, addresses: A} = r.results.traceFailures as any;
	expect(small).toMatchObject({
		isRpcError: true,
		code: 3,
		frames: 1,
		first: 22,
		codes: [A.REVERTING],
		gasUsed: 'bigint',
	});
	expect(small.keys).not.toContain('trace');
	// 24 kB of code in tens of thousands of frames, sent once
	expect(large).toMatchObject({
		isRpcError: true,
		code: 3,
		codes: [A.LARGE, A.LOOPS_LARGE].sort(),
	});
	expect(large.frames).toBeGreaterThan(10_000);
	expect(large.seconds).toBeLessThan(10);
	await h.dispose();
});
