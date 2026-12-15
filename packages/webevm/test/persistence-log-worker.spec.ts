/**
 * persistence-log-worker.spec.ts: the persistence log (ADR 0019) through the
 * worker path (helpers/persistence-log-worker-check.ts): a consumer's worker
 * module builds the IndexedDB adapter from a database name that crossed as a
 * string, the scenario runs on the worker-hosted node, and after the worker is
 * terminated a new worker and a main-thread node both serve the same chain.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut.ts');
const worker = resolve(here, './helpers/persistence-log-worker.ts');

test('the persistence log through a worker-hosted node and a new worker', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		worker,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
	});
	const workerUrl = new URL('worker.js', h.serverUrl).href;
	const r = await h.run({
		phase: 'once',
		params: {mode: 'persistence-log-worker', workerUrl},
	});
	console.log(
		'\n[persistence-log-worker]',
		JSON.stringify(r.results, null, 2),
		r.errors,
	);
	expect(r.errors).toEqual([]);
	const c = r.results.persistenceLogWorker as any;
	expect(c.head).toBeGreaterThan(20);
	expect(c.workerDiff).toBeUndefined();
	expect(c.mainThreadDiff).toBeUndefined();
	await h.dispose();
});
