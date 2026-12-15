/**
 * persistence-log-expected.ts: what the persistence log battery
 * (helpers/persistence-log.ts) must report, on either engine. A `diff` is the
 * path of the first difference between the chain a node built and the chain a
 * fresh node loaded from its storage, so every one must be `undefined`.
 */
import {expect} from '@playwright/test';

const REFUSAL = /refusing to load the saved chain/;

export function assertPersistenceLog(c: Record<string, any>, engine: string) {
	expect(c.engineId).toBe(engine);

	// A reload after EVERY step of the scenario gives the same chain.
	expect(c.perStep.length).toBeGreaterThan(15);
	for (const s of c.perStep)
		expect({step: s.name, diff: s.diff}).toEqual({
			step: s.name,
			diff: undefined,
		});

	// The whole log over the genesis base dump, then the next block.
	expect(c.wholeReplay.diff).toBeUndefined();
	expect(c.wholeReplay.nextBlockDiff).toBeUndefined();
	// No base dump but the genesis one: every record is replayed.
	expect(c.wholeReplay.compactions).toEqual(['compact 0']);
	expect(c.wholeReplay.records).toBeGreaterThan(25);

	expect(c.computeStateRootDiff).toBeUndefined();

	// The real IndexedDB adapter: an idle base dump was taken and truncated the
	// log, and with the default policy the log holds every record since the
	// revert's base dump.
	expect(c.indexedDB.idleDiff).toBeUndefined();
	expect(c.indexedDB.idleCovers).toBeGreaterThan(0);
	expect(c.indexedDB.idleRecordsLeft).toBeLessThan(4);
	expect(c.indexedDB.defaultDiff).toBeUndefined();
	expect(c.indexedDB.defaultRecords).toBeGreaterThan(0);

	expect(c.manualMining.txsInBlock).toBe(3);
	expect(c.manualMining.diff).toBeUndefined();
	expect(c.intervalMining.blocks).toBeGreaterThanOrEqual(3);
	expect(c.intervalMining.diff).toBeUndefined();
	// A loadState is written as a base dump, by the request that loaded.
	expect(c.loadState.callsOfLoad).toEqual([
		expect.stringMatching(/^compact \d+$/),
	]);
	expect(c.loadState.diff).toBeUndefined();

	// A read does not change what a later block does (so a replay, which runs
	// no reads, matches).
	expect(c.readLeak).toEqual({emptyAccountKept: true, diff: undefined});

	// ---- crashes: the chain as of the last request that resolved ----
	const k = c.crashes;
	expect(k.midAppend).toEqual({resolved: false, diff: undefined});
	expect(k.midAppendCheat).toEqual({resolved: false, diff: undefined});
	expect(k.suffix.resolved).toBe(false);
	expect(k.suffix.batch).toMatch(/^append \d+,\d+,\d+,\d+$/);
	expect(k.suffix.headGrewBy).toBe(2);
	expect(k.suffix.prefixDiff).toBeUndefined();
	expect(k.suffix.keptHashesMatch).toBe(true);
	expect(k.suffix.nextParentIsHead).toBe(true);
	// The policy's base dump was due, and the tab died before it was written.
	expect(k.beforeCompaction.recordsBefore).toBe(6);
	expect(k.beforeCompaction.compactCalls).toBe(1);
	expect(k.beforeCompaction.diff).toBeUndefined();
	expect(k.midCompaction).toEqual({dead: true, diff: undefined});
	expect(k.beforeTruncate.dead).toBe(true);
	expect(k.beforeTruncate.coveredRecordsLeft).toBeGreaterThan(0);
	expect(k.beforeTruncate.diff).toBeUndefined();
	expect(k.replacingCompaction).toEqual({resolved: false, diff: undefined});
	expect(k.appendRejected.error).toMatch(/QuotaExceededError/);
	// The read after the failed append wrote a base dump before it resolved.
	expect(k.appendRejected.callsOfNextRead).toEqual([
		expect.stringMatching(/^compact \d+$/),
	]);
	expect(k.appendRejected.diff).toBeUndefined();

	// ---- refusals: each tamper fails createNode, writing nothing ----
	const r = c.refusals;
	for (const name of [
		'timestamp',
		'parentHash',
		'outcome',
		'sender',
		'droppedTransaction',
		'rawBytes',
		'format',
		'gap',
		'noBaseDump',
		'unknownCheat',
		'stateRoot',
	]) {
		expect({name, message: r[name].message}).toEqual({
			name,
			message: expect.stringMatching(REFUSAL),
		});
		expect({name, untouched: r[name].untouched}).toEqual({
			name,
			untouched: true,
		});
	}
	expect(r.timestamp.message).toMatch(/comes out with hash/);
	expect(r.parentHash.message).toMatch(/names parent/);
	expect(r.outcome.message).toMatch(/different receipts/);
	expect(r.droppedTransaction.message).toMatch(/different receipts/);
	expect(r.format.message).toMatch(/format 2/);
	expect(r.gap.message).toMatch(/a record is missing/);
	expect(r.noBaseDump.message).toMatch(/no base dump/);
	expect(r.stateRoot.message).toMatch(/state root/);
	// ...and the untampered log loads.
	expect(Number(r.controlHead)).toBeGreaterThan(5);

	// ---- what existed before the log ----
	const l = c.legacy;
	expect(l.currentRelease).toEqual({
		loadedDiff: undefined,
		continuedDiff: undefined,
		retagged: true,
	});
	expect(l.consumerAdapter.diff).toBeUndefined();
	expect(l.consumerAdapter.saves).toBe(l.consumerAdapter.head);
	expect(l.memoryPersistence.diff).toBeUndefined();
	expect(l.saveThenLog).toEqual({diff: undefined, wholeLoad: undefined});
	expect(l.loadMethod.withTail).toMatch(/only a node can replay/);
	expect(l.loadMethod.wholeDiff).toBeUndefined();
	expect(l.chainIdMismatch).toEqual({
		head: '0x0',
		baseChainId: 1337,
		recordsLeft: 0,
	});
	expect(l.hardforkMismatch.message).toMatch(/hardfork/);
	expect(l.hardforkMismatch.untouched).toBe(true);

	// ---- one request at a time ----
	const q = c.concurrency;
	expect(q.duringAppend.settledWhileHeld).toEqual([]);
	expect(q.duringAppend.order).toEqual(['tx1', 'read', 'tx2']);
	expect(q.duringAppend.readSawTx1).toBe(true);
	expect(q.duringAppend.diff).toBeUndefined();
	// Requests made while a base dump is being written resolve without waiting
	// for it, and their records go into the log behind it.
	expect(q.duringCompaction.resolvedWhileHeld).toEqual(['tx2', 'tx3', 'tx4']);
	const held: string[] = q.duringCompaction.callsWhileHeld;
	const snap = held.findIndex(
		(x) => x.startsWith('compact ') && x !== 'compact 0',
	);
	expect(snap).toBeGreaterThan(0);
	expect(held.slice(snap + 1)).toEqual(['append 3', 'append 4', 'append 5']);
	expect(q.duringCompaction.diff).toBeUndefined();

	// ---- the base dump policy ----
	const p = c.policy;
	expect(p.byCount.compactions).toBe(1 + 3); // genesis, then every 3 of 10
	expect(p.byCount.recordsLeft).toBe(1);
	expect(p.byCount.diff).toBeUndefined();
	expect(p.deferredOverCheats.afterCheats).toBe(0);
	expect(p.deferredOverCheats.afterBlock).toBe(1);
	expect(p.deferredOverCheats.diff).toBeUndefined();
	expect(p.whenIdle).toEqual({
		belowMin: 0,
		atMin: 1,
		afterDispose: 0,
		diff: undefined,
	});
}

/** The cross-engine half, run on the revm cut only. */
export function assertPersistenceLogEngines(c: Record<string, any>) {
	expect(c.defaultToRevm).toEqual({
		writer: '@ethereumjs/evm',
		reader: 'revm-wasm',
		diff: undefined,
		rpcDiff: undefined,
	});
	expect(c.revmToDefault).toEqual({
		writer: 'revm-wasm',
		reader: '@ethereumjs/evm',
		diff: undefined,
		rpcDiff: undefined,
	});
	expect(c.differentExecution).toMatch(REFUSAL);
	expect(c.differentExecution).toMatch(/different receipts/);
	expect(c.untouched).toBe(true);
}
