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

	// One implementation serves both entries, so every refusal it makes has to
	// name the entry and the engine the consumer actually chose.
	const refusals = (r.results as any).refusals as Record<
		string,
		Record<string, string>
	>;
	for (const [name, factory] of [
		['revm', 'createRevmEngine'],
		['evm2', 'createEvm2Engine'],
	]) {
		const e = refusals[name];
		const entry = `webevm/${name}`;
		expect(e.nodeEngineId).toBe(`${name}-wasm`);
		expect(e.refusedFork).toContain(
			`${entry}: the ${name} engine does not admit hardfork 'amsterdam'`,
		);
		expect(e.unknownFork).toContain(`${entry}: no ${name} spec is known`);
		expect(e.badState).toContain(`${entry}: the state manager does not have`);
		expect(e.badState).toContain(`The ${name} engine reads`);
		expect(e.unbound).toContain(`${entry}: the engine was asked for a read`);
		expect(e.secondNode).toContain(
			`${entry}: this engine is already connected`,
		);
		expect(e.secondNode).toContain(`${factory}() once per createNode()`);
		expect(e.read).toContain(`${entry}: the call is invalid`);
		expect(e.transact).toContain(`${entry}: the transaction is invalid`);
		expect(e.transact).toContain('NonceTooHigh');
	}
});
