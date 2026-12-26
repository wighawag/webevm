/** What helpers/trace-failures.ts must report. */
import {expect} from '@playwright/test';

/* eslint-disable @typescript-eslint/no-explicit-any */
export function assertTraceFailures(r: any): void {
	const {addresses: A, code, cases, withoutOption, history} = r;
	const brief = (c: any) =>
		c.trace?.frames.map((f: any) => [
			f.kind,
			f.depth,
			f.failure ?? 'ok',
			f.lastPc ?? null,
			f.jumps,
		]);

	// ---- a failure two calls down ----
	expect(brief(cases.nested)).toEqual([
		['CALL', 0, 'revert', 47, []],
		['CALL', 1, 'revert', 22, [2, 10]],
	]);
	const [outer, inner] = cases.nested.trace.frames;
	expect(outer).toMatchObject({
		from: A.FROM,
		to: A.CALLER,
		codeAddress: A.CALLER,
		output: '0xaa',
		jumpsDropped: false,
		dataDropped: false,
	});
	expect(cases.nested.trace.framesDropped).toBe(0);
	expect(cases.nested.trace.codes).toEqual({
		[A.CALLER]: code[A.CALLER],
		[A.REVERTING]: code[A.REVERTING],
	});
	expect(inner).toMatchObject({
		from: A.CALLER,
		to: A.REVERTING,
		input: '0xee',
		output: '0xaa',
		value: '0',
	});
	expect(cases.nested.data).toBe('0xaa');
	// an estimate and a fill say the same, but for the gas there was
	for (const c of [cases.estimate, cases.fill]) {
		expect(brief(c)).toEqual(brief(cases.nested));
		expect(c.code).toBe(3);
	}

	// ---- the other ways to fail ----
	for (const c of [cases.outOfGas, cases.estimateOutOfGas]) {
		const [f] = c.trace.frames;
		expect(f.failure).toBe('out-of-gas');
		expect(f.gasUsed).toBe(f.gasLimit);
		expect(f.jumps.length).toBeGreaterThan(50);
		expect(new Set(f.jumps)).toEqual(new Set([3]));
	}
	expect(cases.outOfGas.trace.frames[0].gasLimit).toBe('1000');
	// a contract made during the run is gone from the state, and its code is known
	expect(brief(cases.createdThenFailed)).toEqual([
		['CALL', 0, 'revert', expect.any(Number), []],
		['CREATE', 1, 'ok', 9, []],
		['CALL', 1, 'invalid', 0, []],
	]);
	const [, created, called] = cases.createdThenFailed.trace.frames;
	expect(called.codeAddress).toBe(created.to);
	expect(cases.createdThenFailed.trace.codes[created.to]).toBe('0xfe');
	expect(brief(cases.staticViolation)[1].slice(0, 4)).toEqual([
		'STATICCALL',
		1,
		'static-call-violation',
		4,
	]);
	// a deployment: the code that ran is the init code
	expect(brief(cases.deployment)).toEqual([
		['CREATE', 0, 'revert', 22, [2, 10]],
	]);
	expect(cases.deployment.trace.frames[0].input).toBe(code[A.REVERTING]);
	expect(cases.deployment.trace.codes).toEqual({});
	// a delegated account: the code of what it delegates to
	const [, delegated] = cases.delegated.trace.frames;
	expect(delegated.callTarget).toBe(A.DELEGATED);
	expect(delegated.lastPc).toBe(22);
	expect(delegated.codeAddress).toBe(A.REVERTING);
	// a recursion without end, and a run whose data cannot all be kept
	const recursion = cases.recursion.trace.frames;
	expect(recursion.length).toBeGreaterThan(200);
	expect(recursion.at(-1).depth).toBe(recursion.length - 1);
	expect(r.afterRecursion.trace.frames).toHaveLength(2);
	const heavy = cases.heavy.trace.frames;
	expect(heavy.filter((f: any) => f.input.length > 2)).toHaveLength(4);
	expect(heavy.at(-1).dataDropped).toBe(true);
	expect(heavy[0].failure).toBe('out-of-gas');
	// every kind, and what may be called inside a static call
	expect(brief(cases.kinds).map((f: any) => f.slice(0, 3))).toEqual([
		['CALL', 0, 'revert'],
		['CALLCODE', 1, 'ok'],
		['STATICCALL', 1, 'ok'],
		['CALL', 2, 'revert'],
		['CREATE2', 1, 'ok'],
	]);
	expect(cases.badJump.trace.frames[0].failure).toBe('invalid-jump');
	expect(cases.unknown.trace.frames[0].failure).toBe('unknown-opcode');
	expect(brief(cases.hugeRevert).map((f: any) => f[2])).toEqual([
		'revert',
		'out-of-gas',
	]);
	// more jumps than are kept: said, and none given
	expect(cases.long.trace.frames[0]).toMatchObject({
		failure: 'out-of-gas',
		jumps: [],
		jumpsDropped: true,
	});
	// nothing ran, or nothing failed: nothing to tell
	expect(cases.insufficientBalance.trace).toBeNull();
	expect(cases.insufficientBalance.code).toBe(3);
	expect(cases.succeeds.resolved).toBe('0x');
	expect(cases.notExecuted.trace).toBeNull();

	// ---- the error is otherwise the one of a node without the option ----
	for (const [name, without] of Object.entries<any>(withoutOption)) {
		expect(without.trace, name).toBeNull();
		expect({...cases[name], trace: null}, name).toEqual(without);
		expect(without.keys, name).not.toContain('trace');
	}

	// ---- the state and the block of the read ----
	const ranAt = ({trace}: any) => [
		trace.codes[A.REVERTING],
		trace.frames[0].lastPc,
	];
	expect(ranAt(history.past)).toEqual([code[A.REVERTING], 22]);
	expect(ranAt(history.head)).toEqual(['0x60006000fd', 4]);
	expect(ranAt(history.overridden)).toEqual(['0x5b5b60006000fd', 6]);
	expect(r.concurrent.reverting.trace.frames[0].to).toBe(A.REVERTING);
	expect(r.concurrent.looping.trace.frames[0].to).toBe(A.LOOPING);

	// ---- a replay is the transaction when it spent the receipt's gas ----
	const {reverting, outOfGas, withCalldata, atTheFloor} = r.replayed;
	for (const same of [withCalldata, atTheFloor])
		expect(same.lessIntrinsic).toBe(same.receipt);
	expect(BigInt(atTheFloor.receipt)).toBe(21_000n + 1000n * 40n);
	expect(reverting.status).toBe('0x0');
	expect(reverting.lessIntrinsic).toBe(reverting.receipt);
	expect(outOfGas.receipt).toBe('30000');
	expect(outOfGas.lessIntrinsic).toBe('30000');
	// with the transaction's own limit, `eth_call` gives it 21000 more
	expect(outOfGas.ownLimit).toBe('51000');

	// ---- run again only when the answer is a failure, and unseen ----
	expect(r.steps).toEqual({
		'a call that succeeds': 0,
		'an estimate that searches': 0,
		'a call that fails': 1,
		'an estimate that fails': 1,
	});
	expect(r.printed).toEqual(['eth_call 7']);
	expect(r.sameState).toBe(true);

	// ---- never in the way ----
	for (const name of ['throws', 'otherData', 'otherGas']) {
		expect(r.tracingFails[name], name).toMatchObject({
			code: 3,
			message: 'execution reverted',
			data: '0x01',
			trace: null,
		});
	}
	expect(r.tracingFails.theSame.trace.frames).toHaveLength(1);

	expect(r.refused.notCalled).toContain(
		'createNode({traceFailures: traceFailures()})',
	);
	expect(r.refused.undeclared).toMatch(
		/engine 'test-stub' cannot record what ran.*webevm\/evm2/s,
	);
}
