/**
 * Which wasm engine the revm specs run on: revm, or evm2 with `WASM_ENGINE=evm2`
 * (see the file of the same name in packages/webevm/test).
 *
 * The wasm comes from the copy webevm itself resolves, so this package needs
 * neither `revm-wasm` nor `evm2-wasm`.
 */
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Loader} from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const webevmEntry = createRequire(import.meta.url).resolve('webevm');
const fromWebevm = createRequire(webevmEntry);

const selected = process.env.WASM_ENGINE ?? 'revm';
if (selected !== 'revm' && selected !== 'evm2')
	throw new Error(`WASM_ENGINE must be revm or evm2, not '${selected}'`);

export const WASM_ENGINE_ID = `${selected}-wasm`;

export const wasmEngineBuild: {
	loader: Record<string, Loader>;
	alias: Record<string, string>;
} = {
	loader: {'.wasm': 'binary'},
	alias: {
		'revm-wasm/revm.wasm': fromWebevm.resolve(
			`${selected}-wasm/${selected}.wasm`,
		),
		...(selected === 'evm2'
			? {'webevm/revm': resolve(here, 'helpers/evm2-as-revm.ts')}
			: {}),
	},
};
