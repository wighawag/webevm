/**
 * WHICH WASM ENGINE the `revm-*.spec.ts` suite runs on.
 *
 * `webevm/evm2` and `webevm/revm` are one implementation over two artifacts
 * (ADR 0020), so evm2 is held to the revm suite itself, not to a copy of it:
 *
 *   playwright test                              everything, on revm
 *   WASM_ENGINE=evm2 playwright test test/revm-  the revm-* specs, on evm2
 *
 * For evm2, `wasmEngineBuild` redirects four imports while the page is bundled:
 * the engine module, by path and by package name, and the two `revm-wasm`
 * imports. The specs and their helpers do not know. A run cannot fall back to
 * revm unnoticed: each engine refuses the other's artifact, so half a redirection
 * throws, and none at all fails every spec that asserts `WASM_ENGINE.id`.
 */
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Loader, Plugin, PluginBuild} from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const ENGINES = {
	revm: {
		id: 'revm-wasm',
		name: 'revm',
		entry: 'webevm/revm',
		wasm: 'revm-wasm/revm.wasm',
		recordsCallsSince: '0.6.0',
	},
	evm2: {
		id: 'evm2-wasm',
		name: 'evm2',
		entry: 'webevm/evm2',
		wasm: 'evm2-wasm/evm2.wasm',
		recordsCallsSince: '0.1.0',
	},
} as const;

const selected = process.env.WASM_ENGINE ?? 'revm';
if (!(selected in ENGINES))
	throw new Error(`WASM_ENGINE must be revm or evm2, not '${selected}'`);

export const WASM_ENGINE = ENGINES[selected as keyof typeof ENGINES];

/** The artifact on disk, for a spec that serves it next to the page. */
export const wasmPath = require.resolve(WASM_ENGINE.wasm);

const redirect = (filter: RegExp, path: string) => (build: PluginBuild) =>
	build.onResolve({filter}, () => ({path}));

export const wasmEngineBuild: {
	loader: Record<string, Loader>;
	plugins?: Plugin[];
} = {
	loader: {'.wasm': 'binary'},
	...(selected === 'evm2'
		? {
				plugins: [
					{
						name: 'evm2-under-test',
						setup(build: PluginBuild) {
							const engine = resolve(here, 'helpers/evm2-as-revm.ts');
							redirect(/^(\.\.\/)+src\/revm\.js$/, engine)(build);
							redirect(/^webevm\/revm$/, engine)(build);
							redirect(
								/^revm-wasm$/,
								resolve(here, 'helpers/evm2-wasm-as-revm-wasm.ts'),
							)(build);
							redirect(/^revm-wasm\/revm\.wasm$/, wasmPath)(build);
						},
					},
				],
			}
		: {}),
};
