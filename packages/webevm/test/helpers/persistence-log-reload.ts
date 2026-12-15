/**
 * persistence-log-reload.ts: the persistence log across a REAL page reload
 * (ADR 0019). Phase 'write' runs the whole scenario (every kind of record) on
 * a node persisting to IndexedDB through the default adapter and returns its
 * fingerprint; the spec reloads the page, which wipes every JS object while
 * IndexedDB survives; phase 'read' creates a fresh node over the same database
 * and returns ITS fingerprint, which must be identical. The in-page battery
 * (./persistence-log.ts) covers each record and each crash point with a new
 * node over the same storage; this is the same claim with nothing of the
 * first page left.
 *
 * ENGINE-PARAMETERISED: ./cut.ts and ./cut-revm.ts each pass their engine and
 * their own database name.
 */
import {createNode, createIndexedDBPersistence} from '../../src/index.js';
import type {EngineFactory} from './conformance.js';
import {
	SCENARIO,
	fingerprint,
	runScenario,
	scenarioOptions,
	walletFor,
} from './persistence-log-scenario.js';

/**
 * Two databases: the adapter's default policy over the whole scenario, and a
 * LONG LOG (no base dump after genesis, and no revert, whose base dump would
 * truncate it), so the reload replays every record.
 */
const LONG = {compactEvery: 1_000_000_000, compactWhenIdle: false} as const;
const longSteps = SCENARIO.filter((s) => !s.name.startsWith('evm_snapshot'));

export async function persistenceLogWriteBoth(
	db: string,
	makeEngine?: EngineFactory,
) {
	return {
		policy: await persistenceLogWrite(db, makeEngine),
		long: await persistenceLogWrite(`${db}-long`, makeEngine, true),
	};
}

export async function persistenceLogReadBoth(
	db: string,
	makeEngine?: EngineFactory,
) {
	return {
		policy: await persistenceLogRead(db, makeEngine),
		long: await persistenceLogRead(`${db}-long`, makeEngine),
	};
}

const HISTORY = 16;

export async function persistenceLogWrite(
	db: string,
	makeEngine?: EngineFactory,
	long = false,
) {
	const adapter = createIndexedDBPersistence({db, ...(long ? LONG : {})});
	await adapter.clear();
	const node = await createNode({
		...scenarioOptions(),
		persistence: adapter,
		...(makeEngine ? {engine: await makeEngine()} : {}),
	});
	await runScenario(
		{node, wallet: walletFor(node)},
		undefined,
		long ? longSteps : SCENARIO,
	);
	const fp = await fingerprint(node, {historyBlocks: HISTORY});
	const log = await adapter.loadLog();
	return {
		engineId: node.engine.id,
		fingerprint: fp,
		records: log?.records.length ?? 0,
		covers: log?.covers,
	};
}

export async function persistenceLogRead(
	db: string,
	makeEngine?: EngineFactory,
) {
	const started = performance.now();
	const node = await createNode({
		...scenarioOptions(),
		persistence: createIndexedDBPersistence({db}),
		...(makeEngine ? {engine: await makeEngine()} : {}),
	});
	const loadMs = performance.now() - started;
	const fp = await fingerprint(node, {historyBlocks: HISTORY});
	await node.dispose();
	return {engineId: node.engine.id, fingerprint: fp, loadMs};
}
