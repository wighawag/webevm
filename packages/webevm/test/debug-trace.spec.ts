/**
 * debug-trace.spec.ts: `debug_traceTransaction` and `debug_traceCall`
 * (`webevm/debug-trace`, ADR 0024), on a node of each engine: the trace is evm2's on
 * all three. The transactions and geth's answers are in fixtures/geth-traces.json,
 * made by docs/spikes/debug-traces-against-geth.
 */
import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {
	assertDebugTrace,
	assertDebugTraceSafety,
} from './debug-trace-expected.js';

const here = dirname(fileURLToPath(import.meta.url));
const mount = (page: Parameters<typeof mountHarness>[0], worker?: string) =>
	mountHarness(page, {
		cut: resolve(here, './helpers/cut-debug-trace.ts'),
		...(worker && {worker: resolve(here, worker)}),
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: {loader: {'.wasm': 'binary'}},
	});
const fixture = JSON.parse(
	readFileSync(resolve(here, './fixtures/geth-traces.json'), 'utf8'),
);

for (const engine of ['default', 'revm', 'evm2'])
	test(`a node on the ${engine} engine traces as geth does, or says why not`, async ({
		page,
	}) => {
		const h = await mount(page);
		const r = await h.run({phase: 'once', params: {engine, fixture}});
		expect(r.errors).toEqual([]);
		const t = r.results.debugTrace as Record<string, any>;
		console.log(
			`[debug-trace] ${engine}: ${t.large.steps} steps, outline ${t.large.outlineMs} ms, a window of 100 ${t.large.windowMs} ms; recursion: ${t.large.deep}`,
		);
		assertDebugTrace(t, engine);
		await h.dispose();
	});

for (const engine of ['default', 'evm2'])
	test(`a trace never harms the chain of a node on the ${engine} engine`, async ({
		page,
	}) => {
		const h = await mount(page, './helpers/debug-trace-worker.ts');
		const r = await h.run({
			phase: 'once',
			params: {
				engine,
				seeds: 25,
				// the node in the Worker is on the default engine
				...(engine === 'default' && {
					workerUrl: new URL('worker.js', h.serverUrl).href,
				}),
			},
		});
		expect(r.errors).toEqual([]);
		const t = r.results.debugTrace as Record<string, any>;
		console.log(`[debug-trace] ${engine}: ${JSON.stringify(t).slice(0, 900)}`);
		assertDebugTraceSafety(t);
		await h.dispose();
	});

test('through a Worker, whose module gives the tracer', async ({page}) => {
	const h = await mount(page, './helpers/debug-trace-worker.ts');
	const workerUrl = new URL('worker.js', h.serverUrl).href;
	const r = await h.run({phase: 'once', params: {workerUrl}});
	expect(r.errors).toEqual([]);
	const {refused, last, unknown} = r.results.debugTrace as any;
	expect(refused).toMatch(
		/`debugTrace` is not supported by createWorkerNode\(\).*exposeNode/s,
	);
	expect(last).toMatchObject({
		op: 'RETURN',
		stack: ['0x20', '0x0'],
		memory: [`0x${'1'.padStart(64, '0')}`],
	});
	expect(unknown).toMatchObject({name: 'RpcError', code: -32000});
	await h.dispose();
});
