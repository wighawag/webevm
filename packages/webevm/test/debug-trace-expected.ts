/** What helpers/debug-trace.ts must report, on every engine. */
import {expect} from '@playwright/test';

/* eslint-disable @typescript-eslint/no-explicit-any */
const word = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;

export function assertDebugTrace(r: any, engine: string): void {
	// ---- the same as geth: steps, stacks, memory, storage, gas, calls, logs, states ----
	expect(r.geth.wrong).toEqual([]);
	expect(r.geth.count).toBeGreaterThan(40);
	expect(r.geth.steps).toBeGreaterThan(60_000);

	// ---- a cheat before a block is part of what its transactions ran on ----
	const {cheats} = r;
	for (const seen of [cheats.here, cheats.reverted, cheats.loaded, r.reloaded])
		expect(seen).toEqual(['0x1', '0x2']);
	expect(cheats.afterLoad).toBe('0x4');
	// and reads say what they said: the head has the cheats made since, a past block has not
	for (const past of [cheats.past, cheats.loadedPast, cheats.oldPast])
		expect(past).toEqual([word(0), word(1), word(3)]);
	expect(cheats.old).toMatch(
		/^-32000 .*block 2 was saved by webevm 0\.18 or before/,
	);
	expect(cheats.oldThenMined).toBe('0x3');
	expect(cheats.bare).toMatch(
		/^-32000 .*No block was mined since its state was loaded/,
	);
	expect(r.sameNumber).toEqual([
		expect.stringMatching(/^-32000 .*its block was replaced/),
		'0x2',
	]);
	expect(r.lost).toEqual({
		asked: expect.stringMatching(/^-32000 .*is not where its record says/),
		mined: 1,
	});
	expect(r.blockHash).toEqual({
		traced: engine === 'default' ? 'a hash' : 'zero',
		same: true,
	});
	// what a receipt cannot tell is refused, and never given wrong
	expect(r.destroyed).toEqual(
		engine === 'default'
			? Array(2).fill(
					expect.stringMatching(/^-32000 .*it could be wrong: .*was destroyed/),
				)
			: Array(2).fill('the child gave nothing'),
	);
	const noCode =
		'0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
	expect(r.undelegated).toEqual({
		code: '0x',
		codeHash: noCode,
		seen: [noCode, noCode],
	});
	expect(r.lowerNumber).toEqual([
		'0x8',
		expect.stringMatching(/^-32000 .*has a lower number/),
	]);
	if (engine === 'default')
		expect(r.otherEngine).toEqual({
			same: true,
			replayed: expect.stringMatching(/^-32000 .*on another engine or/),
		});
	expect(r.changesNothing).toBe(true);

	// ---- windows, and the outline ----
	const {windows} = r;
	expect(windows.calls).toEqual({count: 19, same: true});
	expect(windows.loop).toMatchObject({same: true});
	expect(windows.loop.count).toBeGreaterThan(1500);
	expect(windows.loopOutline).toMatchObject({
		steps: windows.loop.count,
		jumpsMatch: true,
		jumps: 200,
		lastPcsMatch: true,
	});
	expect(windows.callsOutline).toMatchObject({
		steps: 19,
		jumpsMatch: true,
		lastPcsMatch: true,
		frames: [
			{
				type: 'CALL',
				depth: 1,
				parent: -1,
				error: 'execution reverted',
				output: '0xaa',
				firstStep: 0,
				endStep: 19,
			},
			{
				type: 'CALL',
				depth: 2,
				parent: 0,
				output: '0x',
				firstStep: 8,
				endStep: 12,
				lastPc: 3,
			},
		],
	});
	for (const [recording, steps] of [
		[windows.callsRecording, 19],
		[windows.loopRecording, windows.loop.count],
	]) {
		expect(recording).toMatchObject({
			steps,
			format: 7,
			failed: true,
			isAlone: true,
			same: true,
		});
	}
	expect(windows.loopRecording.bytesPerStep).toBeLessThan(40);
	expect(windows.callsOutline.frames[1]).not.toHaveProperty('error');
	expect(windows.past).toEqual([]);
	expect(windows.limited).toBe(3);

	// ---- refusals: each says what to do ----
	const {refusals} = r;
	expect(refusals).toEqual({
		unknown: expect.stringMatching(/^-32000 transaction not found/),
		tooOld: expect.stringMatching(
			/^-32000 historical state not available: .*before block 1.*The oldest block it can trace is 4 \(stateHistory: \{blocks: 2\}\)/,
		),
		noHistory: expect.stringMatching(/^-32000 .*created without stateHistory/),
		noHistoryCall: 'no error',
		noOption: expect.stringMatching(/^-32601 .*needs the debugTrace option/),
		javascript: expect.stringMatching(
			/^-32602 .*Use callTracer, prestateTracer, webevmOutlineTracer, webevmRecordingTracer/,
		),
		inherited: expect.stringMatching(/^-32602 /),
		limit: expect.stringMatching(/^-32602 .*limit must be a whole number/),
		blockOverrides: expect.stringMatching(/^-32602 block overrides/),
		txIndex: expect.stringMatching(/^-32602 txIndex/),
		badOverride: expect.stringMatching(/^-32602 .*nope/),
		oldBlock: expect.stringMatching(/^-32000 historical state not available/),
		notLoaded: expect.stringMatching(
			/^-32603 .*could not be loaded.*no network/,
		),
		loadedAfterAll: 'no error',
		tooLarge: expect.stringMatching(
			/^-32000 the trace is too large.*\{"offset":0,"limit":1000\}/,
		),
		advised: 'answered at 4',
		advisedPrestate: 'answered at 2',
		smallEnough: 'no error',
		outlined: 'no error',
		contradictsReceipt: expect.stringMatching(
			/^-32000 the trace is not given.*0x[0-9a-f]{64} \(number 0 of block 2\) did not end as its receipt says\. It had gas \d+, and the receipt has 21001\./,
		),
		wrongOption: expect.stringMatching(/debugTrace must be a function/),
		unaffordable: expect.stringMatching(/^-32000 the call cannot run/),
	});

	expect(r.loading).toEqual({block: '0x0', traced: false});

	// ---- a call ----
	const {calls} = r;
	expect([calls.queued, calls.head, calls.past, calls.overridden]).toEqual(
		[8, 7, 7, 41].map(word),
	);
	expect(calls.price).toBe(word(1_000_000_000));
	expect(calls.empty).toBe(true);
	expect(calls.head2).toBe(word(7));
	expect(calls.estimate).toMatch(/^3 execution reverted/);
	expect(calls.failure).toMatchObject({
		// what an estimate may use at most, on Osaka
		gas: '0x1000000',
		error: 'execution reverted',
		output: '0xaa',
		calls: [{type: 'CALL'}],
	});
	expect(r.impersonated).toEqual({
		from: '0x00000000000000000000000000000000000000a5',
		output: word(2),
	});

	expect(r.twice).toEqual(
		Array(2).fill(
			expect.stringMatching(/another transaction has the same hash/),
		),
	);
	expect(r.threw).toBe(false);

	// ---- the limits ----
	const {large} = r;
	expect(large.deep).toMatch(/^\d{3,4} frames$|needs more stack or memory/);
	expect(large.heavyPrestate).toBe('no error');
	expect(large.heavyLogs).toBe('answered at 2');
	expect(large.heavyAdvised).toBe('answered at 2');
	expect(large.heavy).toMatch(/^-32000 the trace is too large/);
	expect(large.steps).toBeGreaterThan(900_000);
	expect(large.window).toBe(100);
	expect(large.whole).toMatch(/^-32000 the trace is too large/);
	expect(large.after).toBe('0x0');
}

/** What helpers/debug-trace-safety.ts must report. */
export function assertDebugTraceSafety(r: any): void {
	const {twins, calls, during, interval, killed} = r;
	// same roots, same dump (history included), same records saved
	expect(twins.wrong).toEqual([]);
	expect(twins.transactions).toBeGreaterThan(200);
	expect(twins.traces).toBeGreaterThan(500);
	expect(twins.broken).toBeGreaterThan(50);
	expect(calls.differ).toEqual([]);
	expect(calls.reverted).toBeGreaterThan(5);
	expect(calls.compared - calls.reverted).toBeGreaterThan(5);
	expect(during).toEqual({
		same: true,
		order: 'trace balance snapshot send mine root call revert dump',
	});
	expect(interval).toMatchObject({allMined: true, sameRoot: true});
	expect(interval.traces).toBeGreaterThan(5);
	expect(interval.blocks).toBeGreaterThan(5);
	if (!killed) return;
	expect(killed).toMatchObject({same: true, goesOn: 2});
	expect(killed.cut).toBeGreaterThan(0);
}
