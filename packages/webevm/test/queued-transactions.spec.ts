/**
 * queued-transactions.spec.ts: the queue of a node that mines on a timer or on demand, on
 * the default engine. The battery is helpers/queued-transactions.ts; revm runs it in
 * revm-queued-transactions.spec.ts.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {assertQueuedTransactions} from './queued-transactions-expected.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut.ts');

test('queued transactions: estimates count them, and one that cannot run costs the others nothing (default engine)', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
	});
	const r = await h.run({phase: 'once', params: {mode: 'queued-transactions'}});

	console.log('\n[queued-transactions] errors:', r.errors);
	const c = r.results.queuedTransactions as Record<string, any>;
	console.log('[queued-transactions]', JSON.stringify(c, null, 2));
	expect(r.errors).toEqual([]);
	expect(c.engineId).toBe('@ethereumjs/evm');
	assertQueuedTransactions(c);

	await h.dispose();
});
