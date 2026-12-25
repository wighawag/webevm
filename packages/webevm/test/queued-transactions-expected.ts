/** The assertions on helpers/queued-transactions.ts, the same for every engine. */
import {expect} from '@playwright/test';

export function assertQueuedTransactions(c: Record<string, any>) {
	const {manual, interval} = c.estimate;
	for (const e of [manual, interval]) {
		// 21000 and one fresh slot, against 21000 and two.
		expect(e.alone).toBeLessThan(50_000);
		expect(e.default).toBeGreaterThan(60_000);
		expect(e.pending).toBe(e.default);
		expect(e.filled).toBe(e.default);
		expect(e.latest).toBe(e.alone);
		expect(e.number).toBe(e.alone);
		expect(e.block.head).toBeLessThan(25_000);
		expect(e.block.next).toBeGreaterThan(40_000);
		expect(e.overridden).toBeGreaterThan(e.alone);
		expect(e.overridden).toBeLessThan(e.default);
		expect(e.untouched).toBe(true);
	}
	expect(interval.status).toBe('0x1');
	expect(interval.afterwards).toBeLessThanOrEqual(interval.default);

	const i = c.interval;
	expect(i.one).toEqual({waiting: null, second: 1, first: 1, other: 1});
	expect(i.stillWaiting).toBe(null);
	expect(i.two).toBe(3);
	expect(i.dropped).toEqual([null, null]);
	expect(i.fine).toBe(4);
	expect(i.sink).toBe(6);
	expect(i.warnings).toHaveLength(2);
	expect(i.warnings[0]).toContain(i.replay);
	expect(i.warnings[0]).toContain('nonce too low');
	expect(i.warnings[1]).toContain(i.poor);
	expect(i.warnings[1]).toContain('insufficient funds');

	expect(c.sync.gap).toContain('nonce too high');
	expect(c.sync.replay).toContain('nonce too low');
	expect(c.sync.underpriced).not.toBe('accepted');
	expect(c.sync.other).toBe(1);
	expect(c.sync.fine).toBe('accepted');
	expect(c.sync.nonce).toBe('0x1');

	expect(c.snapshot).toEqual({mined: 2, taken: null, again: 2});
	expect(c.manual.mine).toContain('nonce too high');
	expect(c.reload).toEqual({sameHead: true, mined: 1});
}
