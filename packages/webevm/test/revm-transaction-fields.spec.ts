/**
 * revm-transaction-fields.spec.ts: the transaction-fields battery on a wasm engine, which
 * reports what a transaction paid.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {assertTransactionFields} from './transaction-fields-expected.js';
import {WASM_ENGINE, wasmEngineBuild} from './wasm-engine-under-test.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut-revm.ts');

test('a transaction is reported whole: its fields give its hash back (revm)', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: wasmEngineBuild,
	});
	const r = await h.run({phase: 'once', params: {mode: 'transaction-fields'}});

	console.log('\n[revm-transaction-fields] errors:', r.errors);
	const c = r.results.revmTransactionFields as Record<string, any>;
	console.log('[revm-transaction-fields]', JSON.stringify(c, null, 2));
	expect(r.errors).toEqual([]);
	// The battery really ran on revm, not silently on the default engine.
	expect(c.engineId).toBe(WASM_ENGINE.id);
	assertTransactionFields(c);

	await h.dispose();
});
