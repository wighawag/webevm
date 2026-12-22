/** `evm2-wasm` under `revm-wasm`'s names. See ../wasm-engine-under-test.ts. */
export * from 'evm2-wasm';
export {
	createEvm2 as createRevm,
	createEvm2Sync as createRevmSync,
	Evm as Revm,
} from 'evm2-wasm';
