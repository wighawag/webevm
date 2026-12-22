/**
 * revm.ts — `webevm/revm`: the node's EVM, backed by `revm-wasm`.
 *
 * ```ts
 * import {createNode} from 'webevm';
 * import {createRevmEngine} from 'webevm/revm';
 * import {wasmUrl} from 'revm-wasm/wasm-url';           // bundler-resolved asset
 *
 * const node = await createNode({engine: await createRevmEngine({wasm: wasmUrl})});
 * ```
 *
 * OPT-IN, AND IN ITS OWN ENTRY POINT. The core never imports this module, so a
 * consumer who does not import it ships no revm (ADR 0006, and the bundle-size
 * assertion in `packages/benchmarks/test/evm.spec.ts` enforces it). `revm-wasm`
 * is nevertheless a plain `dependency`: a JS-only consumer pays install bytes
 * and ZERO bundle bytes.
 *
 * WASM DELIVERY IS ONE CODE PATH. `revm-wasm` accepts bytes, a `URL`, a string,
 * a `Response` or an already-compiled `WebAssembly.Module`, so whatever the
 * caller has (a bundler-resolved asset, a URL fetched at runtime, a module
 * compiled once and reused) is passed straight through. NOTE FOR NODE: the
 * `revm-wasm/wasm-url` export is a `file:` URL, and Node's `fetch` cannot
 * resolve that scheme — in Node, read the bytes first
 * (`readFileSync(fileURLToPath(wasmUrl))`) and pass those. In a browser the URL
 * works as-is.
 *
 * The engine itself is ./wasm-engine.ts, shared with `webevm/evm2`.
 */
import {createRevm, type SpecName, type WasmSource} from 'revm-wasm';
import {SimpleStateManagerStore} from './revm-state-store.js';
import type {Engine} from './types.js';
import {
	createWasmEngine,
	WASM_REFUSED_HARDFORKS,
	WASM_SPEC_BY_HARDFORK,
} from './wasm-engine.js';

/** This engine's stable identifier, as reported by `node.engine.id`. */
export const REVM_ENGINE_ID = 'revm-wasm';

export interface RevmEngineOptions {
	/**
	 * The `revm-wasm` module: bytes, a `URL`, a string URL, a `Response`, or an
	 * already-compiled `WebAssembly.Module` (the one to prefer when several nodes
	 * share one compilation). Passed through to `revm-wasm` untouched.
	 */
	wasm: WasmSource;
}

/**
 * ethereumjs hardfork name -> revm spec: the hardforks this engine ADMITS.
 * Frozen. What makes a fork admissible is documented on
 * `WASM_SPEC_BY_HARDFORK` in ./wasm-engine.ts.
 */
export const REVM_SPEC_BY_HARDFORK: Readonly<Record<string, SpecName>> =
	WASM_SPEC_BY_HARDFORK;

/**
 * Hardforks revm HAS a spec for and this engine still refuses, each with the
 * reason quoted verbatim in the refusal. Frozen. See `WASM_REFUSED_HARDFORKS` in
 * ./wasm-engine.ts.
 */
export const REVM_REFUSED_HARDFORKS: Readonly<Record<string, string>> =
	WASM_REFUSED_HARDFORKS;

/**
 * Build a revm-backed engine, serving BOTH halves of the seam: `call` for the
 * node's reads and `transact` for the transactions it mines and commits (see
 * ./wasm-engine.ts for how the two differ, which is validity and nothing else).
 *
 * The wasm is fetched and compiled HERE, so a consumer can start the download
 * while the UI paints and hand the finished engine to `createNode()` afterwards.
 * The engine binds to the node's state later, through the seam's
 * `connect(context)` hook (ADR 0006: an injected engine exists before the node
 * does, so it cannot capture anything at construction).
 *
 * ONE ENGINE PER NODE. The returned engine binds to the first node it is given
 * to and REFUSES a second, because rebinding would silently re-point the first
 * node's reads and transactions at the second node's state. To pay the wasm
 * compilation only once, compile it yourself and pass the same
 * `WebAssembly.Module` to each `createRevmEngine()` call — that is what the
 * `wasm` option accepting a compiled module is for.
 */
export async function createRevmEngine(
	options: RevmEngineOptions,
): Promise<Engine> {
	const store = new SimpleStateManagerStore('webevm/revm');
	const revm = await createRevm({wasm: options.wasm, state: store});
	return createWasmEngine(revm, store, {
		id: REVM_ENGINE_ID,
		entry: 'webevm/revm',
		name: 'revm',
		recordsCallsSince: '0.6.0',
	});
}
