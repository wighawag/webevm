/**
 * undo-log-scenario.ts: a short chain with cheats between its blocks, the same whoever
 * runs it. ../fixtures/chain-saved-by-0.18.json is what webevm 0.18.0 saved of it, made
 * by docs/spikes/debug-traces-against-geth/saved-by-0.18.mjs with this file.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
export const slot = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
export const COUNTS = `0x${'a2'.padStart(40, '0')}`;
/** Signed with 0x11..11, nonces 0 to 5, to {@link COUNTS}, chain 31337. */
export interface UndoLogChain {
	sender: string;
	raws: string[];
}

export const undoLogOptions = ({sender}: UndoLogChain) => ({
	chainId: 31337,
	hardfork: 'osaka' as const,
	stateHistory: {blocks: 32},
	genesisTimestamp: 1n,
	blockEnv: {timestamp: 9n},
	initialBalances: {[sender]: 10n ** 21n},
});

type Ask = (method: string, ...params: unknown[]) => Promise<any>;

/** Each transaction adds 1 to slot 0. Before blocks 1, 3 and 4 something else changes it, or an account. */
export async function runUndoLogScenario(ask: Ask, {raws}: UndoLogChain) {
	await ask('evm_setCode', COUNTS, '0x5f54600101805f555f5260205ff3');
	await ask('evm_setStorageAt', COUNTS, slot(0), slot(10));
	await ask('eth_sendRawTransaction', raws[0]);
	await ask('eth_sendRawTransaction', raws[1]);
	await ask('evm_setStorageAt', COUNTS, slot(0), slot(20));
	await ask('eth_sendRawTransaction', raws[2]);
	await ask('evm_setBalance', `0x${'77'.repeat(20)}`, '0x5');
	await ask('eth_sendRawTransaction', raws[3]);
	await ask('evm_setStorageAt', COUNTS, slot(0), slot(30));
}

/** Slot 0 at the end of each block, and what a call then returned. */
export async function readsOf(ask: Ask): Promise<number[][]> {
	const out: number[][] = [];
	for (let block = 0; block <= 4; block++) {
		const at = `0x${block.toString(16)}`;
		out.push([
			Number(await ask('eth_getStorageAt', COUNTS, '0x0', at)),
			// `0x` at block 0, where the contract is not there yet
			Number(`${await ask('eth_call', {to: COUNTS}, at)}`.replace(/^0x$/, '0')),
		]);
	}
	return out;
}

/** A store of the log, in memory. */
export function memoryLog(saved: any = {base: null, records: []}) {
	const held = structuredClone(saved);
	return {
		held,
		adapter: {
			compactWhenIdle: false as const,
			compactEvery: 1000,
			loadLog: async () =>
				held.base === null && held.records.length === 0
					? null
					: structuredClone(held),
			appendLog: async (records: any) => {
				held.records.push(...structuredClone(records));
			},
			compactLog: async (base: any, covers: number) => {
				held.base = structuredClone(base);
				held.covers = covers;
				held.records = held.records.filter((r: any) => r.seq > covers);
			},
		},
	};
}
