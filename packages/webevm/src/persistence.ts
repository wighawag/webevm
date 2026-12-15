/**
 * persistence.ts: the IndexedDB persistence adapter for the node, and an
 * in-memory one.
 *
 * `createIndexedDBPersistence()` keeps a LOG (ADR 0019): a base dump (one
 * `dumpState`, tagged with the last record it covers) plus one record per mined
 * block and per state cheat, so a block costs one small `put` however long the
 * chain is, instead of a structured clone of the whole chain. Before the log it
 * wrote the whole dump after every block, as `createMemoryPersistence()` and any
 * adapter with only `load` / `save` still do.
 *
 * THE LAYOUT IS THE OLD ONE, EXTENDED IN PLACE: the base dump is the record the
 * adapter always wrote, in the same database, object store and key, so a chain
 * saved by an earlier version loads unchanged; and the log records live in that
 * SAME store under array keys `[key, seq]`, which IndexedDB orders after every
 * string key, so they never collide with the base dump and a range over
 * `[key, ...]` reads one chain's log. No new object store means no version
 * bump: an earlier webevm still opens the database (and reads the base dump),
 * and deleting the database deletes the log with it.
 */
import type {
	LogPersistenceAdapter,
	PersistedLog,
	PersistedLogRecord,
	PersistenceAdapter,
	SerializedState,
} from './types.js';

export interface IndexedDBPersistenceOptions {
	/** Database name. Default `'webevm'`. */
	db?: string;
	/** Object store name. Default `'state'`. */
	store?: string;
	/** Key of this chain inside the store. Default `'node-state'`. */
	key?: string;
	/**
	 * `false` returns the adapter as it was before the log: `load` / `save` of
	 * the whole dump, which the node then writes after every block. Default
	 * `true`.
	 */
	log?: boolean;
	/** See {@link LogPersistenceAdapter.compactEvery}. */
	compactEvery?: number;
	/** See {@link LogPersistenceAdapter.compactWhenIdle}. */
	compactWhenIdle?: {afterMs: number; minRecords: number} | false;
}

/**
 * The IndexedDB adapter: a {@link LogPersistenceAdapter}, and still a
 * {@link PersistenceAdapter} for code that calls `load` / `save` itself.
 */
export interface IndexedDBPersistence
	extends PersistenceAdapter, LogPersistenceAdapter {
	/**
	 * The saved chain as ONE dump, when it is one: the base dump, when no log
	 * record follows it. THROWS when records follow it, since only a node can
	 * replay them: pass the adapter to `createNode` instead.
	 */
	load(): Promise<SerializedState | null>;
	/**
	 * Save `state` as the whole chain: it replaces the base dump and drops the
	 * log, so the next node loads exactly `state`.
	 */
	save(state: SerializedState): Promise<void>;
	/** Delete the saved chain (base dump and log). */
	clear(): Promise<void>;
}

/** The tag a base dump carries in the store, beside the dump's own fields. */
interface StoredSnapshotTag {
	format: 1;
	covers: number;
}
type StoredSnapshot = SerializedState & {log?: StoredSnapshotTag};

function untag(stored: StoredSnapshot): SerializedState {
	const {log: _log, ...state} = stored;
	return state as SerializedState;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function done(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () =>
			reject(tx.error ?? new Error('webevm: IndexedDB transaction aborted'));
	});
}

export function createIndexedDBPersistence(
	opts: IndexedDBPersistenceOptions & {log: false},
): PersistenceAdapter;
export function createIndexedDBPersistence(
	opts?: IndexedDBPersistenceOptions & {log?: true},
): IndexedDBPersistence;
export function createIndexedDBPersistence(
	opts?: IndexedDBPersistenceOptions,
): PersistenceAdapter | IndexedDBPersistence;
export function createIndexedDBPersistence(
	opts: IndexedDBPersistenceOptions = {},
): PersistenceAdapter | IndexedDBPersistence {
	const dbName = opts.db ?? 'webevm';
	const storeName = opts.store ?? 'state';
	const key = opts.key ?? 'node-state';
	let dbPromise: Promise<IDBDatabase> | undefined;

	function getDb(): Promise<IDBDatabase> {
		if (!dbPromise) {
			dbPromise = new Promise((resolve, reject) => {
				// Version 1, as it always was: the log needs no store of its own.
				const req = indexedDB.open(dbName, 1);
				req.onupgradeneeded = () => {
					const db = req.result;
					if (!db.objectStoreNames.contains(storeName))
						db.createObjectStore(storeName);
				};
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(req.error);
			});
		}
		return dbPromise;
	}

	if (opts.log === false) {
		return {
			async load(): Promise<SerializedState | null> {
				const db = await getDb();
				const tx = db.transaction(storeName, 'readonly');
				const stored = (await request(tx.objectStore(storeName).get(key))) as
					| StoredSnapshot
					| undefined;
				return stored ? untag(stored) : null;
			},
			async save(state: SerializedState): Promise<void> {
				const db = await getDb();
				const tx = db.transaction(storeName, 'readwrite');
				tx.objectStore(storeName).put(state, key);
				return done(tx);
			},
		};
	}

	/** Every log record of this chain, or those up to `upTo`. */
	const logRange = (upTo = Infinity) =>
		IDBKeyRange.bound([key, -Infinity], [key, upTo]);

	async function loadLog(): Promise<PersistedLog | null> {
		const db = await getDb();
		const tx = db.transaction(storeName, 'readonly');
		const store = tx.objectStore(storeName);
		const [stored, records] = await Promise.all([
			request(store.get(key)) as Promise<StoredSnapshot | undefined>,
			request(store.getAll(logRange())) as Promise<PersistedLogRecord[]>,
		]);
		if (stored === undefined && records.length === 0) return null;
		return {
			base: stored === undefined ? null : untag(stored),
			...(stored?.log === undefined ? {} : {covers: stored.log.covers}),
			records,
		};
	}

	return {
		compactEvery: opts.compactEvery,
		compactWhenIdle: opts.compactWhenIdle,
		loadLog,

		async appendLog(records: readonly PersistedLogRecord[]): Promise<void> {
			const db = await getDb();
			const tx = db.transaction(storeName, 'readwrite');
			const store = tx.objectStore(storeName);
			for (const r of records) store.put(r, [key, r.seq]);
			return done(tx);
		},

		async compactLog(state: SerializedState, covers: number): Promise<void> {
			const db = await getDb();
			// ONE TRANSACTION: the base dump and the truncation commit together, so
			// there is no moment where both the base dump and the records it covers are
			// gone or both are kept. The node would cope with the second (it skips a
			// covered record), not with a record above `covers` dropped, which this
			// range cannot reach.
			const tx = db.transaction(storeName, 'readwrite');
			const store = tx.objectStore(storeName);
			const tagged: StoredSnapshot = {...state, log: {format: 1, covers}};
			store.put(tagged, key);
			store.delete(logRange(covers));
			return done(tx);
		},

		async load(): Promise<SerializedState | null> {
			const log = await loadLog();
			if (log === null || log.base === null) {
				if (log !== null && log.records.length > 0)
					throw new Error(
						`webevm: the IndexedDB store '${storeName}' of database '${dbName}' holds a log for '${key}' and no base: it cannot be read as one state.`,
					);
				return null;
			}
			const covers = log.covers ?? Infinity;
			if (log.records.some((r) => r.seq > covers))
				throw new Error(
					`webevm: the chain saved under '${key}' is a base dump plus a log of later blocks, which only a node can replay. ` +
						`Pass this adapter to createNode({persistence}) to load it, or read the node's dumpState() once it is loaded.`,
				);
			// A plain dump: the fields only a log's replay reads go.
			const {logTip: _tip, unfolded: _unfolded, ...state} = log.base;
			return state as SerializedState;
		},

		async save(state: SerializedState): Promise<void> {
			const db = await getDb();
			const tx = db.transaction(storeName, 'readwrite');
			const store = tx.objectStore(storeName);
			// Untagged, and the log dropped with it: this IS the whole chain now.
			store.put(state, key);
			store.delete(logRange());
			return done(tx);
		},

		async clear(): Promise<void> {
			const db = await getDb();
			const tx = db.transaction(storeName, 'readwrite');
			const store = tx.objectStore(storeName);
			store.delete(key);
			store.delete(logRange());
			return done(tx);
		},
	};
}

/** An in-memory adapter (handy for tests / SSR / proving the round-trip). */
export function createMemoryPersistence(
	initial?: SerializedState | null,
): PersistenceAdapter {
	let stored: SerializedState | null = initial ?? null;
	return {
		async load() {
			return stored;
		},
		async save(state) {
			stored = state;
		},
	};
}
