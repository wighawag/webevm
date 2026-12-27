/**
 * persistence-log-expected.ts: what the persistence log battery
 * (helpers/persistence-log.ts) must report, on either engine. A `diff` is the
 * path of the first difference between the chain a node built and the chain a
 * fresh node loaded from its storage, so every one must be `undefined`.
 */
import {expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

/**
 * EVERY METHOD THE NODE ANSWERS: each `case '...'` label of `src/node.ts`. The
 * battery calls each once and reloads (`more.everyMethod`), so a method added
 * to the node is reported UNTESTED until the battery knows how to call it, and
 * a method that changes the chain without a record shows as a reload diff.
 */
export function nodeMethods(): string[] {
	const src = readFileSync(
		fileURLToPath(new URL('../src/node.ts', import.meta.url)),
		'utf8',
	);
	return [
		...new Set([...src.matchAll(/case '([a-zA-Z0-9_]+)'/g)].map((m) => m[1])),
	].sort();
}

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
	for (const method of ['eth_call', 'eth_estimateGas', 'eth_fillTransaction'])
		expect({method, ...c.readLeak[method]}).toEqual({
			method,
			emptyAccountKept: true,
			diff: undefined,
		});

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
	// The genesis compaction, then the one the policy queued, tried after the
	// tab died (so it was due, and lost).
	expect(k.beforeCompaction.compactCalls).toEqual([
		'compact 0',
		expect.stringMatching(/^compact \d+ \(dead\)$/),
	]);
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
	expect(r.sender.message).toMatch(/cannot be replayed: nonce too high/);
	expect(r.rawBytes.message).toMatch(/different receipts/);
	expect(r.unknownCheat.message).toMatch(/not a state cheat this webevm logs/);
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
	// A dump webevm 0.10.0 wrote loads through the log as the whole-dump path
	// loads it, round-trips byte for byte, carries on and reloads.
	expect(l.currentRelease).toEqual({
		fixtureBlocks: 6,
		loadedDiff: undefined,
		roundTrip: undefined,
		continuedDiff: undefined,
		retagged: true,
		// A node that only read it left it untagged, and it loads again.
		untouchedByReader: true,
		reloadedDiff: undefined,
	});
	expect(l.consumerAdapter.diff).toBeUndefined();
	expect(l.consumerAdapter.saves).toBe(l.consumerAdapter.head);
	expect(l.memoryPersistence.diff).toBeUndefined();
	expect(l.saveThenLog).toEqual({diff: undefined, wholeLoad: undefined});
	expect(l.loadMethod.withTail).toMatch(/only a node can replay/);
	expect(l.loadMethod.wholeDiff).toBeUndefined();
	// Another chain's base: a node that only reads leaves it (that chain still
	// reloads); the first block writes this chain's genesis over it, covering
	// its records, then the block's record.
	expect(l.chainIdMismatch).toEqual({
		head: '0x0',
		untouchedByReader: true,
		original: undefined,
		baseChainId: 1337,
		coversOtherChain: true,
		records: ['block'],
		diff: undefined,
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
	// A compaction does not wait for a block boundary (cheats since the head
	// are carried unfolded), and the reload is exact right after the cheats and
	// after the next block.
	expect(p.overCheats.afterCheats).toBeGreaterThanOrEqual(1);
	expect(p.overCheats.diffAfterCheats).toBeUndefined();
	expect(p.overCheats.diff).toBeUndefined();

	assertMore(c.more);
	expect(p.whenIdle).toEqual({
		belowMin: 0,
		atMin: 1,
		afterDispose: 0,
		diff: undefined,
	});
}

/** helpers/persistence-log-more.ts. */
function assertMore(m: Record<string, any>) {
	// Every method the node answers: called once, then reloaded exactly. A state
	// cheat leaves a record under its own name.
	const methods = nodeMethods();
	expect(Object.keys(m.everyMethod).sort()).toEqual(methods);
	for (const [method, r] of Object.entries<any>(m.everyMethod)) {
		expect({method, outcome: r.outcome}).not.toEqual({
			method,
			outcome: 'UNTESTED',
		});
		expect({method, diff: r.diff}).toEqual({method, diff: undefined});
		if (r.cheatRecord !== undefined)
			expect({method, cheatRecord: r.cheatRecord}).toEqual({
				method,
				cheatRecord: true,
			});
	}
	expect(
		Object.values(m.everyMethod).filter((r: any) => r.cheatRecord).length,
	).toBe(13);

	// The default consumer configuration, reloaded after every step.
	expect(m.bareOptions).toEqual({steps: 18, diffs: []});

	// Each failure that leaves a change no record describes compacts instead. (A cheat
	// leaves none: ADR 0025.)
	const f = m.failurePaths;
	expect(f.batch.error).toMatch(/nonce too high/);
	// (the parser's own words differ by browser)
	expect(f.setAccountHalf.error).not.toBe('DID NOT FAIL');
	expect(f.setAccountHalf.balance).toBe('0x0'); // written whole or not at all
	expect(f.loadStatePart.error).not.toBe('DID NOT FAIL');
	// On a store still owed its base dump, a block or a cheat writes it first
	// ('compact 0'), and a failure that left something then compacts over it; a `loadState`
	// writes one base dump. Never an append.
	expect(f.batch.calls).toEqual(['compact 0', 'compact 0']);
	expect(f.setAccountHalf.calls).toEqual(['compact 0']);
	expect(f.loadStatePart.calls).toEqual(['compact 0']);
	for (const name of ['batch', 'setAccountHalf', 'loadStatePart'])
		expect({name, diff: f[name].diff}).toEqual({name, diff: undefined});

	// A store that cannot be written fails what needs it durable, not reads,
	// not startup, and never appends over a base dump that does not cover what
	// came before.
	const s = m.storageFailure;
	expect(s.reads.txError).toMatch(/QuotaExceededError/);
	expect(s.reads.head).toBe('0x2');
	expect(s.reads.firstRead).toEqual([
		expect.stringMatching(/^compact \d+$/),
		'compact failed',
	]);
	expect(s.reads.secondRead).toEqual([]);
	expect(s.reads.nextTx).toEqual([expect.stringMatching(/^compact \d+$/)]);
	expect(s.reads.diff).toBeUndefined();
	// Opening the store writes nothing; the first transaction's base dump
	// fails, and the same request compacts over its block instead.
	expect(s.startup.startCalls).toEqual(['load']);
	expect(s.startup.calls).toEqual([
		'load',
		'compact 0',
		'compact failed',
		'compact 1',
	]);
	expect(s.startup.diff).toBeUndefined();
	expect(s.untagged.calls).toEqual([
		'load',
		'compact 0',
		'compact failed',
		'compact 1',
	]);
	expect(s.untagged.diff).toBeUndefined();
	// A revert or a `loadState` is saved, or fails, whatever failed before it.
	for (const [how, answer] of [
		['evm_revert', 'true'],
		['loadState', 'undefined'],
	]) {
		expect(s.replaced[`${how}, the store works again`]).toEqual({
			answer,
			calls: ['compact'],
			read: '0x1',
			diff: undefined,
		});
		expect(s.replaced[`${how}, the store still fails`]).toEqual({
			answer: 'QuotaExceededError',
			calls: ['compact', 'compact failed'],
			read: '0x1',
			diff: undefined,
		});
	}

	// The receipts digest covers execution, not how a receipt is serialised.
	expect(m.digest).toEqual({
		sameUnderReshaping: true,
		gasChanges: true,
		statusChanges: true,
		logChanges: true,
	});
	// `computeStateRoot` toggled between writing and reloading: loads, same chain.
	expect(m.rootToggle).toEqual({
		'false->true': {error: undefined, diff: undefined},
		'true->false': {error: undefined, diff: undefined},
	});
	// `dispose` resolves only once the compaction being written has landed.
	expect(m.dispose).toEqual({
		disposedWhileWriting: false,
		disposedAfter: true,
		head: '0x0',
		reloadedHead: '0x0',
	});
	// Compaction cannot stall: cheats between blocks and compactions, and a
	// session that ends on a cheat.
	expect(m.noStall.pipelined.compactions).toBeGreaterThanOrEqual(2);
	expect(m.noStall.pipelined.recordsLeft).toBeLessThan(4);
	expect(m.noStall.pipelined.diff).toBeUndefined();
	expect(m.noStall.endsOnCheat).toEqual({
		compactions: 1,
		recordsLeft: 0,
		diff: undefined,
	});
	// Two writers on one store: one writer's chain exactly, or refused.
	expect(m.twoWriters['same length, b last']).toEqual({
		loaded: true,
		diffFromB: undefined,
	});
	expect(m.twoWriters['a longer'].loaded).toBe(false);
	expect(m.twoWriters['a longer'].message).toMatch(
		/does not follow the record before it/,
	);
	// A base dump that replaces the chain starts a new record chain: another
	// writer's cheat on the old tip is refused; without it, the chain loads.
	for (const how of ['loadState', 'evm_revert']) {
		const refused = m.replacedTip[`${how}, cheat from b: true`];
		expect({how, loaded: refused.loaded}).toEqual({how, loaded: false});
		expect(refused.message).toMatch(/does not follow the record before it/);
		expect(m.replacedTip[`${how}, cheat from b: false`]).toEqual({
			loaded: true,
			diffFromA: undefined,
		});
	}
	// B opened the store EMPTY, so its first change writes its own base dump
	// over A's loaded chain: B's chain loads, exactly.
	expect(m.replacedTip['b opened the empty store']).toEqual({
		loaded: true,
		diffFromB: undefined,
	});
	assertOpenWritesNothing(m.openWritesNothing);
	// The recovery recipe: a refused chain comes back as its base dump.
	expect(m.recovery.refused).toMatch(/refusing to load the saved chain/);
	expect(m.recovery.recordsDropped).toBeGreaterThan(0);
	expect(m.recovery.head).toBe(m.recovery.baseHead);
	// The old whole-dump IndexedDB adapter still reloads exactly.
	expect(m.wholeDumpAdapter).toEqual({diff: undefined});
}

/** helpers/persistence-log-more.ts, `runOpenWritesNothingChecks` (0.11.1). */
function assertOpenWritesNothing(o: Record<string, any>) {
	// Read, dispose: nothing written, and the next node builds its own genesis.
	expect(o.emptyStore).toEqual({
		calls: ['load'],
		empty: true,
		ownGenesis: '0x1234',
	});
	expect(o.emptyIndexedDB).toEqual({stored: null, ownGenesis: '0x1234'});
	// The first change: the base dump as opened, then the change's record.
	for (const kind of ['block', 'cheat'])
		expect({kind, ...o.firstChange[kind]}).toEqual({
			kind,
			calls: ['load', 'compact 0', 'append 1'],
			baseBlocks: 1,
			covers: 0,
			records: [`${kind} 1`],
			diff: undefined,
		});
	expect(o.interval).toEqual({
		firstCalls: ['load', 'compact 0', 'append 1'],
		diff: undefined,
	});
	expect(o.loadStateFirst).toEqual({
		calls: ['load', 'compact 0'],
		diff: undefined,
	});
	expect(o.revertFirst).toEqual({
		calls: ['load', 'compact 0', 'append 1', 'compact 1'],
		diff: undefined,
	});
	// A crash between the base dump and the record: the chain as opened.
	expect(o.crashBeforeRecord).toEqual({
		resolved: false,
		calls: ['load', 'compact 0', 'append 1'],
		baseWritten: true,
		records: 0,
		diff: undefined,
	});
	// The owed base dump starts a new record chain: a record another node wrote
	// on its own base dump does not follow it.
	expect(o.freshTip.calls).toEqual([
		'load',
		'load',
		'compact 0',
		'append 1',
		'compact 0',
		'append 1',
	]);
	expect(o.freshTip.message).toMatch(/does not follow the record before it/);
	// A crash during the base dump: the store as it was.
	expect(o.crashDuringBase).toEqual({
		resolved: false,
		empty: true,
		diff: undefined,
	});
}

/** The cross-engine half, run on the revm cut only. */
export function assertPersistenceLogEngines(
	c: Record<string, any>,
	engineId: string,
) {
	expect(c.defaultToRevm).toEqual({
		writer: '@ethereumjs/evm',
		reader: engineId,
		diff: undefined,
		rpcDiff: undefined,
	});
	expect(c.revmToDefault).toEqual({
		writer: engineId,
		reader: '@ethereumjs/evm',
		diff: undefined,
		rpcDiff: undefined,
	});
	expect(c.differentExecution).toMatch(REFUSAL);
	expect(c.differentExecution).toMatch(/different receipts/);
	expect(c.untouched).toBe(true);
}
