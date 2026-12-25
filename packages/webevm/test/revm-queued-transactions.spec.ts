/**
 * revm-queued-transactions.spec.ts: the queued-transactions battery on a wasm engine,
 * whose own state callbacks run the queue inside the estimation's checkpoint.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {assertQueuedTransactions} from './queued-transactions-expected.js';
import {WASM_ENGINE, wasmEngineBuild} from './wasm-engine-under-test.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut-revm.ts');

test('queued transactions: estimates count them, and one that cannot run costs the others nothing (revm)', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: wasmEngineBuild,
	});
	const r = await h.run({phase: 'once', params: {mode: 'queued-transactions'}});

	console.log('\n[revm-queued-transactions] errors:', r.errors);
	const c = r.results.revmQueuedTransactions as Record<string, any>;
	console.log('[revm-queued-transactions]', JSON.stringify(c, null, 2));
	expect(r.errors).toEqual([]);
	// The battery really ran on revm, not silently on the default engine.
	expect(c.engineId).toBe(WASM_ENGINE.id);
	assertQueuedTransactions(c);

	await h.dispose();
});
