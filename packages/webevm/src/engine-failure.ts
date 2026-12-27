/**
 * THE ENGINE ITSELF FAILED: it threw something that is no answer about the transaction or
 * the call (a missing part of its setup, no memory left, a trap in the wasm module, a state
 * read that threw). The two built-in engines throw this from `transact`, so that the node
 * can tell it from a transaction the engine REFUSED (`Engine.transact`), which is thrown too.
 *
 * The node then undoes whatever was written: see `transact` in ./node.ts (ADR 0025).
 */
export class EngineFailure extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), {cause});
		this.name = 'EngineFailure';
	}
}
