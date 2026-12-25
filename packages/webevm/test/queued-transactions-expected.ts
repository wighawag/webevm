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
	expect(i.warnings[0]).toContain(i.twin);
	expect(i.warnings[0]).toContain('nonce too low');
	expect(i.warnings[1]).toContain(i.poor);
	expect(i.warnings[1]).toContain('insufficient funds');
	expect(i.again).toContain('insufficient funds');

	const {auto, interval: timer, manual: onDemand} = c.refused;
	const clauses = {
		unfunded: 'insufficient funds for gas * price + value',
		overItsBalance: 'insufficient funds for gas * price + value',
		replay: 'nonce too low',
		legacyBelowBaseFee: 'max fee per gas less than block base fee',
		belowBaseFee: 'max fee per gas less than block base fee',
		contract: 'sender not an eoa',
	};
	for (const [name, clause] of Object.entries(clauses)) {
		for (const refusal of timer.refused[name]) {
			expect(refusal.code, name).toBe(-32000);
			expect(refusal.message, name).toContain(clause);
		}
	}
	// Whatever the mining, the same words.
	expect(timer.refused).toEqual(auto.refused);
	expect(onDemand.refused).toEqual({
		legacyBelowBaseFee: auto.refused.legacyBelowBaseFee,
		belowBaseFee: auto.refused.belowBaseFee,
	});
	for (const n of [auto, timer, onDemand]) expect(n.untouched).toBe(true);
	expect(c.refused.ahead.message).toContain('insufficient funds');
	expect(c.refused.kept).toBe(null);
	expect(c.refused.accepted.code).toBe('accepted');
	expect(c.refused.mined).toEqual([3, 3]);

	const a = c.affordable;
	expect(a.together).toEqual([1, null]);
	expect(a.more.message).toContain('insufficient funds');
	expect(a.exact).toBe(2);
	expect(a.beyond.message).toContain('insufficient funds');
	expect(a.funded).toBe(3);
	expect(a.resent).toBe(true);
	expect(a.left).toBe('0x0');
	expect(a.tooEarly.message).toContain('insufficient funds');
	expect(a.ahead).toBe(5);

	expect(c.value.before.code).toBe(-32000);
	expect(c.value.before.message).toContain('insufficient funds');
	// The gas is not in the estimate.
	expect(c.value.whole).toEqual({code: 'accepted', message: '0x5208'});
	expect(c.value.after).toEqual({code: 'accepted', message: '0x5208'});

	expect(c.sync.gap).toContain('nonce too high');
	expect(c.sync.replay).toContain('nonce too low');
	expect(c.sync.underpriced).toContain('less than block base fee');
	expect(c.sync.other).toBe(1);
	expect(c.sync.fine).toBe('accepted');
	expect(c.sync.nonce).toBe('0x1');

	expect(c.snapshot).toEqual({mined: 2, taken: null, again: 2});
	expect(c.manual.mine).toContain('nonce too high');
	expect(c.manual.funded).toBe(1);
	expect(c.manual.poor).toContain('insufficient funds');
	expect(c.reload).toEqual({sameHead: true, mined: 1});
}
