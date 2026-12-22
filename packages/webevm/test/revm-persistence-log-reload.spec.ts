/**
 * revm-persistence-log-reload.spec.ts: the persistence log (ADR 0019) across a REAL page
 * reload (helpers/persistence-log-reload.ts). Phase 'write' runs every kind of
 * record on a node persisting to IndexedDB through the default adapter; the
 * page is reloaded, so nothing of the first page survives but IndexedDB; phase
 * 'read' loads a fresh node from it. The two fingerprints (every block,
 * receipt, transaction and log, the whole dump, point reads across the
 * history window) must be identical.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {WASM_ENGINE, wasmEngineBuild} from './wasm-engine-under-test.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut-revm.ts');

test('the whole persistence-log scenario survives a real page reload (revm)', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: wasmEngineBuild,
	});
	const w = await h.run({
		phase: 'write',
		params: {mode: 'persistence-log-reload'},
	});
	expect(w.errors).toEqual([]);
	const write = w.results.write as any;
	for (const run of [write.policy, write.long])
		expect(run.engineId).toBe(WASM_ENGINE.id);
	// The default policy: the records since the last base dump (the revert's).
	expect(write.policy.records).toBeGreaterThan(0);
	expect(write.policy.covers).toBeGreaterThan(0);
	// The long log: every record since the genesis base dump.
	expect(write.long.covers).toBe(0);
	expect(write.long.records).toBeGreaterThan(25);

	await h.reload();

	const r = await h.run({
		phase: 'read',
		params: {mode: 'persistence-log-reload'},
	});
	expect(r.errors).toEqual([]);
	const read = r.results.read as any;
	for (const run of ['policy', 'long'] as const) {
		console.log(
			`\n[revm-persistence-log-reload] ${run}: records ${write[run].records}, covers ${write[run].covers}, head ${read[run].fingerprint.head}, load ${Math.round(read[run].loadMs)} ms`,
		);
		expect(read[run].engineId).toBe(WASM_ENGINE.id);
		expect(read[run].fingerprint.head).toBeGreaterThan(20);
		expect(read[run].fingerprint).toEqual(write[run].fingerprint);
	}

	await h.dispose();
});
