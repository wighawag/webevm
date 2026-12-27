/**
 * undo-log-transactions.spec.ts: a block's undo record says what its TRANSACTIONS
 * changed, apart from what changed just before them (ADR 0013), and what it said before
 * is unchanged: reads at a past block, the dump but for one field, and chains that
 * webevm 0.18.0 saved (fixtures/chain-saved-by-0.18.json).
 */
import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';

const here = dirname(fileURLToPath(import.meta.url));
const saved = JSON.parse(
	readFileSync(resolve(here, './fixtures/chain-saved-by-0.18.json'), 'utf8'),
);

for (const engine of ['default', 'evm2'])
	test(`what a block's transactions changed is known apart, on the ${engine} engine`, async ({
		page,
	}) => {
		const h = await mountHarness(page, {
			cut: resolve(here, './helpers/cut-undo-log.ts'),
			coi: false,
			nodePolyfills: ['buffer', 'process', 'global'],
			esbuild: {loader: {'.wasm': 'binary'}},
		});
		const r = await h.run({phase: 'once', params: {engine, saved}});
		expect(r.errors).toEqual([]);
		const t = r.results.undoLog as Record<string, unknown>;

		// [block, slot 0 before it, slot 0 before its transactions]
		const records = [
			[1, 0, 10],
			[2, 11, 'same'],
			[3, 12, 20],
			[4, 21, 21], // the cheat before it was to an account
		];
		expect(t.records).toEqual(records);
		expect(t.reverted).toEqual(records);
		expect(t.fromLog).toEqual(records);
		expect(t.fromBase).toEqual(records);

		expect(t.sameDump).toBe(true);
		for (const reads of [
			t.reads,
			t.loadedReads,
			t.fromLogReads,
			t.fromBaseReads,
		])
			expect(reads).toEqual(saved.reads);
		expect(t.loaded).toEqual(
			records.map(([block, before]) => [block, before, 'unknown']),
		);
		// the cheat after the head is part of what it was loaded with
		expect(t.loadedThenMined).toEqual([5, 30, 'same']);

		expect(t.leftOut).toEqual([[1, 0, 0]]);
		expect(t.filled).toEqual([
			[1, 0, 0],
			[2, 1, 'same'],
		]);
		await h.dispose();
	});
