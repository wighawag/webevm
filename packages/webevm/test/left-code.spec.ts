/**
 * left-code.spec.ts: an account that is gone, or that lost its code, leaves no code behind,
 * and a load gives none back (ADR 0026). webevm 0.18 did both: a saved chain could then fail
 * to open again, or open a little different. What it saved must still open:
 * fixtures/left-code-saved-by-0.18.json, made by docs/spikes/code-left-by-a-destroyed-contract.
 */
import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';

/* eslint-disable @typescript-eslint/no-explicit-any */
const here = dirname(fileURLToPath(import.meta.url));
const saved = JSON.parse(
	readFileSync(
		resolve(here, './fixtures/left-code-saved-by-0.18.json'),
		'utf8',
	),
);

for (const engine of ['default', 'revm', 'evm2'])
	test(`code goes with its account, and saved chains open, on the ${engine} engine`, async ({
		page,
	}) => {
		const h = await mountHarness(page, {
			cut: resolve(here, './helpers/cut-left-code.ts'),
			coi: false,
			nodePolyfills: ['buffer', 'process', 'global'],
			esbuild: {loader: {'.wasm': 'binary'}},
		});
		const r = await h.run({phase: 'once', params: {engine, saved, seeds: 25}});
		expect(r.errors).toEqual([]);
		const t = r.results.leftCode as Record<string, any>;

		const codes = ['0x', '0x', '0xef0100'];
		expect(t.source).toEqual({
			left: [],
			codes,
			loaded: [true, codes],
			reverted: [true, true, codes],
		});
		expect(t.random).toEqual({visits: 100, wrong: []});

		const mine = saved.filter((s: any) => s.engine === engine);
		// among them, chains that 0.18 refuses, and chains that it had opened with the account back
		if (engine !== 'revm')
			expect(new Set(mine.map((s: any) => s.in018))).toEqual(
				new Set([
					'refused',
					'as it was',
					...(engine === 'evm2' ? ['different'] : []),
				]),
			);
		expect(t.from018).toEqual(
			Object.fromEntries(
				mine
					.filter((s: any) => s.store.records.length > 0)
					.map(({name, computeStateRoot}: any) => {
						// Nothing in this log tells the two readings apart: it opens as in 0.18, and
						// says so.
						const isEither =
							name === 'a removed delegation, whose hash is stored';
						return [
							name,
							{
								opened: !isEither,
								...(computeStateRoot && {openedPlain: true}),
								past: true,
								warned: isEither ? 1 : 0,
								// nothing before it opened; then a base dump, and the records after it
								writes: [0, 4],
								marked: true,
								left: [],
								sameAgain: true,
								refused: expect.stringMatching(
									/refusing to load the saved chain.*nothing is lost.*a later webevm may open it/,
								),
								untouched: true,
							},
						];
					}),
			),
		);
		if (engine === 'evm2')
			expect(t.alone).toEqual(Array(2).fill([true, true, '0x']));
		expect(t.byHand).toBe('0x6001');
		await h.dispose();
	});
