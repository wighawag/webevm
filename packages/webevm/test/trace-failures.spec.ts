/**
 * trace-failures.spec.ts: who is refused `traceFailures`, before anything runs:
 * the default engine, and `createWorkerNode()`, whose options are cloned into the
 * Worker. What it does is in revm-trace-failures.spec.ts, since it takes evm2. See
 * docs/adr/0023-a-failed-read-is-run-again-to-say-what-ran.md.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';

const here = dirname(fileURLToPath(import.meta.url));

test('traceFailures: the default engine and createWorkerNode() are refused, with what to do', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut: resolve(here, './helpers/cut.ts'),
		worker: resolve(here, '../src/worker-entry.ts'),
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
	});
	const workerUrl = new URL('worker.js', h.serverUrl).href;
	const r = await h.run({
		phase: 'once',
		params: {mode: 'trace-failures', workerUrl},
	});
	expect(r.errors).toEqual([]);
	const t = r.results.traceFailures as Record<string, string>;
	expect(t.defaultEngine).toMatch(
		/^webevm: the engine '@ethereumjs\/evm' cannot record what ran.*webevm\/evm2 can/s,
	);
	expect(t.worker).toMatch(
		/`traceFailures` is not supported by createWorkerNode\(\).*exposeNode\(\{createEngine:.*createNode:/s,
	);
	await h.dispose();
});
