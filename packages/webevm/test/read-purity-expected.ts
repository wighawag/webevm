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
	expect(c.all.readsRun).toBe(19);
	expect(c.all.diff).toBeUndefined();
}
