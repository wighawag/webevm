/** `webevm/evm2` under `webevm/revm`'s names. See ../wasm-engine-under-test.ts. */
export {
	createEvm2Engine as createRevmEngine,
	EVM2_ENGINE_ID as REVM_ENGINE_ID,
	EVM2_REFUSED_HARDFORKS as REVM_REFUSED_HARDFORKS,
	EVM2_SPEC_BY_HARDFORK as REVM_SPEC_BY_HARDFORK,
} from '../../src/evm2.js';
