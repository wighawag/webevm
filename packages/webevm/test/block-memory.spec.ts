/**
 * block-memory.spec.ts: what the node keeps for each mined block. A dev node that
 * mines on an interval is left open for days, so a block has to cost about its header
 * record (28,800 blocks a day at one every 3 seconds). It cost 36 KB while every block
 * kept its `Block`.
 *
 * Measured in a Node child process, for `--expose-gc`: a page has no exact heap figure.
 */
import {test, expect} from '@playwright/test';
import {build} from 'esbuild';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
const wasmOf = createRequire(import.meta.url).resolve;

const ENGINES = {
	default: 'undefined',
	revm: `await createRevmEngine({wasm: readFileSync(${JSON.stringify(wasmOf('revm-wasm/revm.wasm'))})})`,
	evm2: `await createEvm2Engine({wasm: readFileSync(${JSON.stringify(wasmOf('evm2-wasm/evm2.wasm'))})})`,
};

for (const [name, engine] of Object.entries(ENGINES)) {
	test(`an empty block costs under 2 KB (${name} engine)`, async ({
		browserName,
	}) => {
		test.skip(browserName !== 'chromium', 'it runs in Node, once is enough');
		const dir = mkdtempSync(join(tmpdir(), 'webevm-block-memory-'));
		try {
			const outfile = join(dir, 'measure.mjs');
			await build({
				stdin: {
					resolveDir: src,
					loader: 'ts',
					contents: `
						import {readFileSync} from 'node:fs';
						import {createNode} from './index.ts';
						import {createRevmEngine} from './revm.ts';
						import {createEvm2Engine} from './evm2.ts';
						const node = await createNode({engine: ${engine}, stateHistory: {blocks: 256}});
						const mine = (n) => node.request({method: 'anvil_mine', params: ['0x' + n.toString(16)]});
						const heap = async () => {
							for (let i = 0; i < 3; i++) {
								globalThis.gc();
								await new Promise((r) => setTimeout(r, 20));
							}
							return process.memoryUsage().heapUsed;
						};
						await mine(500);
						const before = await heap();
						await mine(5000);
						process.stdout.write(String((await heap()) - before));
						await node.dispose();
					`,
				},
				bundle: true,
				platform: 'node',
				format: 'esm',
				outfile,
				banner: {
					js: `import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);`,
				},
				logLevel: 'error',
			});
			const out = execFileSync(process.execPath, ['--expose-gc', outfile], {
				encoding: 'utf-8',
				timeout: 60_000,
			});
			const perBlock = Number(out.trim()) / 5000;
			console.log(`[block-memory] ${name}: ${Math.round(perBlock)} bytes`);
			expect(perBlock).toBeGreaterThan(0);
			expect(perBlock).toBeLessThan(2048);
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	});
}
