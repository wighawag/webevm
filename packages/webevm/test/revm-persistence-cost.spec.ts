/**
 * revm-persistence-cost.spec.ts: what saving and reloading cost on the revm (ADR 0019,
 * helpers/persistence-cost.ts). It asserts only the SHAPE (the log's per-block
 * cost does not grow with the chain while the whole dump's does, and every
 * reload comes back to the same head); the numbers are machine-dependent, are
 * logged, and are recorded in docs/spikes/persistence-log/measurements.md.
 * `PERSISTENCE_COST_BLOCKS` sets the chain length (default 400; the recorded numbers used 1000 and 2000), and
 * `PERSISTENCE_COST_THROTTLE` a DevTools CPU throttling rate (e.g. 6, the
 * rough phone the conquest spike 8 measured with).
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {wasmEngineBuild} from './wasm-engine-under-test.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut-revm.ts');

test('what persistence costs per block, log against whole dump (revm)', async ({
	page,
}) => {
	test.setTimeout(900_000);
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
		esbuild: wasmEngineBuild,
	});
	const blocks = Number(process.env.PERSISTENCE_COST_BLOCKS ?? 400);
	const throttle = Number(process.env.PERSISTENCE_COST_THROTTLE ?? 1);
	if (throttle > 1) {
		const cdp = await page.context().newCDPSession(page);
		await cdp.send('Emulation.setCPUThrottlingRate', {rate: throttle});
	}
	const r = await h.run({
		phase: 'once',
		params: {mode: 'persistence-cost', blocks},
	});
	console.log('\n[revm-persistence-cost] errors:', r.errors);
	const c = r.results.persistenceCost as any;
	console.log('[revm-persistence-cost]', JSON.stringify(c, null, 2));
	expect(r.errors).toEqual([]);
	const first = c.checkpoints[0];
	const last = c.checkpoints[c.checkpoints.length - 1];
	// The whole dump's save grows with the chain; the log's append does not.
	expect(c.latency.wholeDump[last]).toBeGreaterThan(c.latency.wholeDump[first]);
	expect(c.appendMs[last]).toBeLessThan(Math.max(5, 3 * c.appendMs[first]));
	for (const row of c.reloads) expect(row.sameHead).toBe(1);
	await h.dispose();
});
