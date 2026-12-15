/**
 * persistence-log-worker-check.ts: the persistence log through the WORKER path
 * (ADR 0019): a worker-hosted node (`createWorkerNode` driving the consumer's
 * own worker module, ./persistence-log-worker.ts, the database name crossing
 * as a string) runs the whole scenario; the worker is terminated; a NEW worker
 * over the same database, and a main-thread node over it, must each serve the
 * same chain.
 */
import {createNode, createIndexedDBPersistence} from '../../src/index.js';
import {createWorkerNode} from '../../src/worker-client.js';
import {
	firstDifference,
	fingerprint,
	runScenario,
	scenarioOptions,
	walletFor,
} from './persistence-log-scenario.js';

const HISTORY = 16;

export async function runPersistenceLogWorkerChecks(workerUrl: string) {
	const db = 'persistence-log-worker';
	await createIndexedDBPersistence({db}).clear();
	const options = {...scenarioOptions(), indexedDB: db} as any;
	const fp = (n: Parameters<typeof fingerprint>[0]) =>
		fingerprint(n, {historyBlocks: HISTORY});

	const first = await createWorkerNode({
		worker: new Worker(workerUrl, {type: 'module'}),
		...options,
	});
	await runScenario({node: first, wallet: walletFor(first)});
	const written = await fp(first);
	await first.dispose(); // terminates the worker

	const second = await createWorkerNode({
		worker: new Worker(workerUrl, {type: 'module'}),
		...options,
	});
	const workerDiff = firstDifference(written, await fp(second));
	await second.dispose();

	const main = await createNode({
		...scenarioOptions(),
		persistence: createIndexedDBPersistence({db}),
	});
	const mainThreadDiff = firstDifference(written, await fp(main));
	await main.dispose();

	return {head: written.head, workerDiff, mainThreadDiff};
}
