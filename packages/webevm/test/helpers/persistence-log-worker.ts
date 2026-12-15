/**
 * persistence-log-worker.ts: A CONSUMER'S WORKER MODULE WITH PERSISTENCE, the
 * shape the offline worlds of the games that use webevm write: a persistence
 * adapter is an object with methods and cannot cross `createWorkerNode`, so
 * the page sends a DATABASE NAME (a string, which clones) and the adapter is
 * built here, on the thread that uses it, with webevm's own worker api doing
 * everything else. With the persistence log (ADR 0019) nothing about this
 * changes: the default adapter is the log.
 */
import {expose} from 'comlink';
import {createIndexedDBPersistence, type NodeOptions} from '../../src/index.js';
import {createNodeWorkerApi} from '../../src/worker-host.js';

const api = createNodeWorkerApi();
expose({
	createNode(options: Omit<NodeOptions, 'persistence'> & {indexedDB?: string}) {
		const {indexedDB, ...rest} = options;
		return api.createNode({
			...rest,
			...(indexedDB
				? {persistence: createIndexedDBPersistence({db: indexedDB})}
				: {}),
		});
	},
});
