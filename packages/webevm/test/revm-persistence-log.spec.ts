/**
 * revm-persistence-log.spec.ts: the persistence log battery (ADR 0019) with
 * the revm engine installed, plus a log across engines: written on one engine
 * and replayed on the other, both ways, and refused when the replaying engine
 * executes differently (persistence-log-expected.ts).
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {nodeMethods} from './persistence-log-expected.js';
import {
	assertPersistenceLog,
	assertPersistenceLogEngines,
} from './persistence-log-expected.js';
import {WASM_ENGINE, wasmEngineBuild} from './wasm-engine-under-test.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut-revm.ts');

test('the persistence log (revm), and a log across engines', async ({page}) => {
	test.setTimeout(300_000);
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: wasmEngineBuild,
	});
	const r = await h.run({
		phase: 'once',
		params: {mode: 'persistence-log', methods: nodeMethods()},
	});
	console.log('\n[revm-persistence-log] errors:', r.errors);
	const c = r.results.persistenceLog as Record<string, any>;
	console.log(
		'[revm-persistence-log]',
		JSON.stringify(c ?? null, null, 2).slice(0, 6000),
	);
	console.log(
		'[revm-persistence-log] engines:',
		JSON.stringify(r.results.persistenceLogEngines ?? null, null, 2),
	);
	// The whole report, for reading a failure (the console line is cut).
	mkdirSync('test-results', {recursive: true});
	writeFileSync(
		`test-results/${'revm-persistence-log'}.json`,
		JSON.stringify(r.results, null, 2),
	);
	expect(r.errors).toEqual([]);
	assertPersistenceLog(c, WASM_ENGINE.id);
	assertPersistenceLogEngines(
		r.results.persistenceLogEngines as Record<string, any>,
		WASM_ENGINE.id,
	);
	await h.dispose();
});
