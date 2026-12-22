/**
 * revm-read-purity.spec.ts: a read changes nothing a later block does
 * (helpers/read-purity.ts), on the revm-wasm engine. The same deterministic chain
 * runs with no reads, with each read shape alone, and with every read; each
 * must equal the read-free run byte for byte (blocks, receipts, logs, dump,
 * root). It failed for 10 of the 17 shapes on the default engine before the
 * engine cleaned its journal and original-storage cache after a read.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {assertReadPurity} from './read-purity-expected.js';
import {WASM_ENGINE, wasmEngineBuild} from './wasm-engine-under-test.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut-revm.ts');

test('a read changes nothing a later block does (revm-wasm)', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: wasmEngineBuild,
	});
	const r = await h.run({phase: 'once', params: {mode: 'read-purity'}});
	console.log(
		'\n[revm-read-purity]',
		JSON.stringify(r.results.readPurity ?? null, null, 2),
		r.errors,
	);
	expect(r.errors).toEqual([]);
	assertReadPurity(r.results.readPurity as any, WASM_ENGINE.id);
	await h.dispose();
});
