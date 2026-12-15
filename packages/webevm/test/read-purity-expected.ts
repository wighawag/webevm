/**
 * read-purity-expected.ts: what the read-purity differential
 * (helpers/read-purity.ts) must report, on either engine.
 */
import {expect} from '@playwright/test';

export function assertReadPurity(c: Record<string, any>, engine: string) {
	expect(c.engineId).toBe(engine);
	// The chain itself: 11 transactions, every one mined and successful.
	expect(c.head).toBe(11);
	expect(c.statuses).toEqual(Array(11).fill('0x1'));
	// Every shape ran its reads, and left nothing a later block can see.
	expect(Object.keys(c.byShape).length).toBe(17);
	for (const [shape, r] of Object.entries<any>(c.byShape)) {
		expect({shape, ran: r.readsRun > 0}).toEqual({shape, ran: true});
		expect({shape, diff: r.diff}).toEqual({shape, diff: undefined});
	}
	// HOW EACH READ ENDED, pinned, so a read that stops reaching the EVM (a
	// parameter refused before execution) fails here instead of counting as run.
	// The node reports every failed execution as `execution reverted`, an
	// out-of-gas one included; the same on both engines.
	const reverted = expect.stringMatching(/^execution reverted/);
	expect(
		Object.fromEntries(
			Object.entries<any>(c.byShape).map(([shape, r]) => [shape, r.outcomes]),
		),
	).toEqual({
		eth_call: ['ok'],
		eth_estimateGas: ['ok'],
		eth_fillTransaction: ['ok'],
		'transient storage': ['ok'],
		CREATE: ['ok', 'ok'],
		'SELFDESTRUCT in a constructor': ['ok'],
		'SELFDESTRUCT with value': ['ok'],
		'precompile 0x03': ['ok'],
		'an empty account': ['ok', 'ok'],
		'value to an empty account': ['ok', 'ok', 'ok', 'ok'],
		'a reverted read': [reverted, reverted],
		'an out-of-gas read': [reverted],
		'a historical eth_call': ['ok'],
		'a stateDiff override': ['ok'],
		'a state override': ['ok'],
		'a read, then evm_setStorageAt': ['ok'],
		'a read, then evm_revert': ['ok'],
	});
	expect(c.all.readsRun).toBe(19);
	expect(c.all.diff).toBeUndefined();
}
