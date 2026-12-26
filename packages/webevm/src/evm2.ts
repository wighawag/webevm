/**
 * evm2.ts: `webevm/evm2`: the node's EVM, backed by evm2 (the revm authors'
 * rewrite of revm) from the `evm2-wasm` package.
 *
 * ```ts
 * import {createNode} from 'webevm';
 * import {createEvm2Engine} from 'webevm/evm2';
 * import {wasmUrl} from 'evm2-wasm/wasm-url';           // bundler-resolved asset
 *
 * const node = await createNode({engine: await createEvm2Engine({wasm: wasmUrl})});
 * node.engine.id; // 'evm2-wasm'
 * ```
 *
 * OPT-IN TWICE. It is its own entry point, like `webevm/revm`, and `evm2-wasm`
 * is NOT a dependency of webevm: install it to use this. What this module needs
 * at runtime is `evm-wasm-loader`, which contains no EVM (ADR 0020).
 *
 * The engine itself is ./wasm-engine.ts, shared with `webevm/revm`: the same
 * hardforks, the same gas, the same rejections. What the `wasm` option accepts,
 * and the note about Node, are the same as in ./revm.ts too.
 */
import {createEvm, type SpecName, type WasmSource} from 'evm-wasm-loader';
import {SimpleStateManagerStore} from './revm-state-store.js';
import type {Engine} from './types.js';
import {
	createWasmEngine,
	WASM_REFUSED_HARDFORKS,
	WASM_SPEC_BY_HARDFORK,
} from './wasm-engine.js';

/** This engine's stable identifier, as reported by `node.engine.id`. */
export const EVM2_ENGINE_ID = 'evm2-wasm';

export interface Evm2EngineOptions {
	/**
	 * The `evm2-wasm` module: bytes, a `URL`, a string URL, a `Response`, or an
	 * already-compiled `WebAssembly.Module` (the one to prefer when several nodes
	 * share one compilation).
	 */
	wasm: WasmSource;
}

/** The hardforks this engine admits: the same as `REVM_SPEC_BY_HARDFORK`. */
export const EVM2_SPEC_BY_HARDFORK: Readonly<Record<string, SpecName>> =
	WASM_SPEC_BY_HARDFORK;

/** The hardforks it refuses, and why: the same as `REVM_REFUSED_HARDFORKS`. */
export const EVM2_REFUSED_HARDFORKS: Readonly<Record<string, string>> =
	WASM_REFUSED_HARDFORKS;

/**
 * Build an evm2-backed engine. It behaves as `createRevmEngine` (./revm.ts)
 * does: the wasm is compiled here, and one engine serves ONE node.
 *
 * `revm.wasm` is refused by name. Both artifacts speak the same ABI, so without
 * that check it would run, and `node.engine.id` would be wrong.
 */
export async function createEvm2Engine(
	options: Evm2EngineOptions,
): Promise<Engine> {
	const store = new SimpleStateManagerStore('webevm/evm2');
	const evm2 = await createEvm({
		wasm: options.wasm,
		state: store,
		expectEngine: 'evm2',
	});
	return createWasmEngine(evm2, store, {
		id: EVM2_ENGINE_ID,
		entry: 'webevm/evm2',
		name: 'evm2',
		recordsCallsSince: '0.1.0',
		recordsFramesSince: '0.2.0',
	});
}
