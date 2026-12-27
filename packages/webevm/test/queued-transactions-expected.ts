/** The assertions on helpers/queued-transactions.ts, the same for every engine. */
import {expect} from '@playwright/test';

/** What the contract's transactions cost and leave: one answer for all engines. */
const CONTRACT_SENDER = {
	gasUsed: [21000, 65326, 53274, 58036, 26010, 21004, 21000],
	cancun: '0xac88c81bf9025cd8f46e268fbfada69a72976307a7f081b9d146c6314fe5b633',
	osaka: '0xac88c81bf9025cd8f46e268fbfada69a72976307a7f081b9d146c6314fe5b633',
	coinbase:
		'0x30dcf890f65735f3e4ea4be9becc06e6aaf05255f6097ab19c43078b07dd9edf',
};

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

	for (const type of ['auto', 'manual', 'interval']) {
		const n = c.nextBlock[type];
		expect(n.times, type).toEqual({
			plain: 1_700_000_100,
			moved: 1_700_000_107,
		});
		expect(n.next).toEqual(Array(3).fill([1_800_000_001, 2]));
		expect(n.same).toBe(true);
		// The head, for who names it, and for every call.
		expect(n.head).toEqual(Array(5).fill([1_700_000_100, 1]));
		expect(n.clock).toEqual({default: 43_111, latest: 23_312});
		expect(n.untouched).toBe(true);
		expect(n.reverted).toBe(true);
		expect(n.mined).toBe(true);
		expect(n.status).toBe('0x1');
	}

	for (const type of ['auto', 'manual', 'interval']) {
		const l = c.later[type];
		// Odd seconds cost more. For a node that mines at once or on demand one of the two
		// blocks is odd, whatever the second. The timer here fires an hour from now, in a
		// second of the same parity as this one, so there it is one or the other.
		for (const limit of l.everySecond)
			expect(limit, type).toBeGreaterThan(
				type === 'interval' ? 23_000 : 43_000,
			);
		expect(new Set(l.everySecond).size).toBe(1);
		expect(l.logged).toBe(l.everySecond.length);
		// The timer's block is after the change, and the others' is not.
		expect(l.writes, type).toBeGreaterThan(
			type === 'interval' ? 43_000 : 23_000,
		);
		if (type !== 'interval') expect(l.writes).toBeLessThan(24_000);
		expect(l.writesLatest).toBeLessThan(24_000);
		// It only ever raises a limit: what works now is not refused for later.
		expect(l.reverts).toBeLessThan(22_000);
		expect(l.set).toBeLessThan(24_000);
		expect(l.capped).toBeLessThan(24_000);
		expect(l.offset).toBeGreaterThan(type === 'interval' ? 43_000 : 23_000);
		if (type !== 'interval') expect(l.offset).toBeLessThan(24_000);
	}

	const i = c.interval;
	expect(i.one).toEqual({waiting: null, second: 1, first: 1, other: 1});
	expect(i.stillWaiting).toBe(null);
	expect(i.two).toBe(3);
	expect(i.dropped).toEqual([null, null]);
	expect(i.fine).toBe(4);
	expect(i.sink).toBe(6);
	expect(i.warnings).toHaveLength(2);
	expect(i.warnings[0]).toContain(i.late);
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
	expect(onDemand.refused).toEqual(auto.refused);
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

	for (const type of ['interval', 'manual']) {
		const w = c.waiting[type];
		const {three, price, gap, final} = w.hashes;
		const nowhere = {
			blockHash: null,
			blockNumber: null,
			transactionIndex: null,
		};
		expect(w.waiting.first).toMatchObject({
			...nowhere,
			hash: three[0],
			from: w.senders.A.toLowerCase(),
			nonce: '0x0',
			value: '0x1',
			type: '0x2',
			maxPriorityFeePerGas: '0xf',
		});
		expect(w.waiting.legacy).toMatchObject({
			...nowhere,
			hash: price,
			from: w.senders.B.toLowerCase(),
			type: '0x0',
		});
		expect(w.waiting.legacy).not.toHaveProperty('maxFeePerGas');
		expect(w.waiting.gap).toMatchObject({...nowhere, hash: gap, nonce: '0x4'});
		expect(w.waiting.receipt).toBe(null);
		expect(w.waiting.upper).toBe(three[0]);
		// One nonce each, whatever replaces it.
		expect(w.counts).toEqual(['0x3', '0x3']);
		const {unaffordable, ...underpriced} = w.refused;
		for (const [name, refusal] of Object.entries<any>(underpriced)) {
			expect(refusal.code, name).toBe(-32000);
			expect(refusal.message, name).toContain(
				'replacement transaction underpriced',
			);
		}
		expect(unaffordable.message).toContain('insufficient funds');
		expect(w.again.message).toContain('replacement transaction underpriced');
		expect(w.replaced.first).toEqual([null, null, null]);
		expect(w.replaced.by).toEqual(['0x5', '0x2', '0x4']);
		expect(w.reverted).toEqual([true, null]);
		expect(w.twice).toBe(true);
		expect(w.mined.three).toEqual([1, null, 1, 1]);
		expect(w.mined.block).toBe('0x1');
		// It took the place of the one it replaced.
		expect(w.mined.order).toBe(final);
	}
	for (const type of ['interval', 'manual']) {
		expect(c.waiting[type].kept).toBe(true);
		expect(c.waiting[type].mined.value).toBe('0x8');
	}
	expect(c.waiting.money.over.message).toContain('insufficient funds');
	expect(c.waiting.money.whole).toBe(1);

	for (const fork of ['cancun', 'osaka', 'coinbase'] as const) {
		const s = c.contract[fork];
		expect(s.status, fork).toEqual([...Array(5).fill('0x1'), '0x0', '0x1']);
		expect(s.from).toEqual([
			...Array(6).fill('0x0000000000000000000000000000000000000444'),
			'0x0000000000000000000000000000000000000777',
		]);
		expect(s.created).toBe('0x00');
		// Called back once, then called by itself: its code ran both times.
		expect(BigInt(s.safe[0])).toBe(0n);
		expect(BigInt(s.safe[1])).toBe(2n);
		expect(BigInt(s.ping)).toBe(1n);
		expect(s.code).toBe('0x5f546001015f5500');
		expect(s.nonce).toBe('0x7');
		expect(s.reloaded).toBe(true);
		expect({gasUsed: s.gasUsed, root: s.root}).toEqual({
			gasUsed: CONTRACT_SENDER.gasUsed,
			root: CONTRACT_SENDER[fork],
		});
	}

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
	for (const refusal of c.sync.over.ahead)
		expect(refusal.message).toContain('nonce too high');
	expect(c.sync.over.kept).toEqual([true, false]);
	expect(c.sync.over.dropped).toBe(true);
	expect(c.sync.over.back).toBe(true);
	expect(c.sync.over.again).toBe(true);
	expect(c.sync.over.more.message).toContain('insufficient funds');
	expect(c.sync.over.stays).toBe(true);
	expect(c.sync.over.next).toBe(1);

	expect(c.snapshot).toEqual({mined: 2, taken: null, again: 2});
	expect(c.manual).toEqual({
		first: [null, 1, null, 1],
		known: [true, false], // one waits, one is dropped
		filled: 2,
		poor: expect.stringContaining('insufficient funds'),
		warned: 1,
		warning: expect.stringMatching(
			/cannot be mined and is dropped: insufficient funds/,
		),
	});
	expect(c.reload).toEqual({sameHead: true, mined: 1});
}
