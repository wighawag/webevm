/**
 * transaction-fields.spec.ts: a transaction's signature, lists and price in the node's
 * answers, on the default engine. The battery is helpers/transaction-fields.ts; revm runs
 * it in revm-transaction-fields.spec.ts.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {assertTransactionFields} from './transaction-fields-expected.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut.ts');

test('a transaction is reported whole: its fields give its hash back (default engine)', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
	});
	const r = await h.run({phase: 'once', params: {mode: 'transaction-fields'}});

	console.log('\n[transaction-fields] errors:', r.errors);
	const c = r.results.transactionFields as Record<string, any>;
	console.log('[transaction-fields]', JSON.stringify(c, null, 2));
	expect(r.errors).toEqual([]);
	expect(c.engineId).toBe('@ethereumjs/evm');
	assertTransactionFields(c);

	await h.dispose();
});
