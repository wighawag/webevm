/**
 * evm2-engine.spec.ts: what is specific to `webevm/evm2`.
 *
 * Both engines run any artifact that speaks the shared ABI, so the danger is
 * confusing them: a node that says `evm2-wasm` and runs revm. The rest of evm2's
 * behaviour is the `revm-*.spec.ts` suite, run with `WASM_ENGINE=evm2`.
 */
import {test, expect} from '@playwright/test';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {mountHarness} from 'playwright-browser-harness';

const here = dirname(fileURLToPath(import.meta.url));

test('webevm/evm2 names itself, and neither engine accepts the other artifact', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut: resolve(here, './helpers/cut-evm2.ts'),
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: {loader: {'.wasm': 'binary'}},
	});
	const r = await h.run({phase: 'once', params: {}});
	await h.dispose();
	expect(r.errors).toEqual([]);
	const c = r.results as Record<string, string>;

	expect(c.exportedId).toBe('evm2-wasm');
	expect(c.nodeEngineId).toBe('evm2-wasm');
	expect(c.evm2GivenRevm).toMatch(
		/^evm2-wasm: this artifact is revm [\d.]+, not evm2/,
	);
	expect(c.revmGivenEvm2).toMatch(
		/^revm-wasm: this artifact is evm2 [\d.]+, not revm/,
	);
	// One engine, one node: refused in this entry point's own words.
	expect(c.secondNode).toContain(
		'webevm/evm2: this engine is already connected',
	);
	expect(c.secondNode).toContain('createEvm2Engine() once per createNode()');
});
