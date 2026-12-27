/**
 * automine.spec.ts: `evm_setAutomine`, and what a queue does with a transaction that cannot
 * run (ADR 0027), through the public surface: each answer, a Worker, estimates and traces
 * while something waits, snapshots, a timer, and random sequences against a model of the
 * rules (./helpers/automine-model.ts).
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';

/* eslint-disable @typescript-eslint/no-explicit-any */
const here = dirname(fileURLToPath(import.meta.url));

for (const engine of ['default', 'revm', 'evm2'])
	test(`mining is turned off and on, on the ${engine} engine`, async ({
		page,
	}) => {
		const h = await mountHarness(page, {
			cut: resolve(here, './helpers/cut-automine.ts'),
			worker: resolve(here, './helpers/debug-trace-worker.ts'),
			coi: false,
			nodePolyfills: ['buffer', 'process', 'global'],
			esbuild: {loader: {'.wasm': 'binary'}},
		});
		const r = await h.run({
			phase: 'once',
			params: {
				engine,
				from: 1,
				count: 40,
				...(engine === 'default' && {
					workerUrl: new URL('worker.js', h.serverUrl).href,
				}),
			},
		});
		expect(r.errors).toEqual([]);
		const t = r.results.automine as Record<string, any>;

		const mined = [[1, 0], null, [1, 1], [1, 2]];
		const switched = {
			start: [true, true],
			answers: [null, null],
			off: [false, false],
			bad: [
				expect.stringMatching(/^-32602 .*expected true or false/),
				expect.stringMatching(/^-32602 .*expected true or false/),
				expect.stringMatching(/^-32601 /),
			],
			waiting: [0, 2],
			on: [[true, true], 1, mined],
			twice: 1,
			gap: expect.stringMatching(/^-32000 nonce too high/),
			afterGap: 1,
			filled: [
				3,
				[
					[1, 0],
					[3, 1],
					[1, 1],
					[1, 2],
					[2, 0],
					[3, 0],
				],
			],
		};
		expect(t.switched).toEqual(switched);
		if (engine === 'default') expect(t.worker).toEqual(switched);

		const {alone, after, head, dearer, steps} = t.estimates;
		expect(dearer).toBe(true);
		// what was measured while it waited is what the head says once it is mined
		expect(head).toBe(after);
		expect(alone).toBeLessThan(50_000);
		expect(steps).toBe(12);

		expect(t.snapshots).toEqual({
			mined: [true, true, true],
			back: [true, true, false],
			next: [true, true, true],
			gone: [true, false, false],
		});
		expect(t.afterRevert).toEqual({
			nonce: 1,
			places: [
				[1, 0],
				[1, 1],
			],
		});
		const stillWaits = expect.stringMatching(
			/^-32000 nonce too high: address 0x\w+, tx: 1, state: 0\. It was sent before, and still waits: it is mined once it can run, so do not sign it again with another nonce\.$/,
		);
		expect(t.words).toEqual({
			words: [stillWaits, true, true, stillWaits, true, true],
			dropped: [1, true, false, true, true],
			again: ['-32000 nonce too low', false],
		});
		expect(t.timer).toEqual({start: false, at: true, more: true});

		const {wrong, ran} = t.model;
		console.log(`[automine] ${engine}: ${JSON.stringify(ran)}`);
		expect(wrong).toEqual([]);
		for (const what of [
			'reload',
			'revert',
			'nonce too high',
			'insufficient funds',
			'steps with a queue under automine',
		])
			expect(ran[what], what).toBeGreaterThan(5);
		await h.dispose();
	});
