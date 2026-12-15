/**
 * persistence-log.spec.ts: the persistence log battery (ADR 0019,
 * helpers/persistence-log.ts) on the default engine, in real Chromium:
 * a reload after every kind of record, a crash at every point, the refusals,
 * what existed before the log, one request at a time with persistence in
 * flight, and the base dump policy (persistence-log-expected.ts).
 */
import {test} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {nodeMethods} from './persistence-log-expected.js';
import {assertPersistenceLog} from './persistence-log-expected.js';
import {expect} from '@playwright/test';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut.ts');

test('the persistence log: reloads, crashes, refusals, compatibility, concurrency, policy', async ({
	page,
}) => {
	test.setTimeout(300_000);
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
	});
	const r = await h.run({
		phase: 'once',
		params: {mode: 'persistence-log', methods: nodeMethods()},
	});
	console.log('\n[persistence-log] errors:', r.errors);
	const c = r.results.persistenceLog as Record<string, any>;
	console.log(
		'[persistence-log]',
		JSON.stringify(c ?? null, null, 2).slice(0, 6000),
	);
	// The whole report, for reading a failure (the console line is cut).
	mkdirSync('test-results', {recursive: true});
	writeFileSync(
		`test-results/${'persistence-log'}.json`,
		JSON.stringify(r.results, null, 2),
	);
	expect(r.errors).toEqual([]);
	assertPersistenceLog(c, '@ethereumjs/evm');
	await h.dispose();
});
