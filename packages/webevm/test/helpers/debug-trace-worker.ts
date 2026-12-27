/** The worker module a consumer writes for `debugTrace`: see ../../src/worker-host.ts. */
import wasm from 'evm2-wasm/evm2.wasm';
import {debugTracer} from '../../src/debug-trace.js';
import {createNode} from '../../src/node.js';
import {createIndexedDBPersistence} from '../../src/persistence.js';
import {exposeNode} from '../../src/worker-host.js';

exposeNode({
	debugTrace: () => debugTracer({wasm}),
	// As the games do it: an adapter cannot be cloned, the name of its database can.
	createNode: ({
		indexedDB,
		...options
	}: Parameters<typeof createNode>[0] & {
		indexedDB?: string;
	} = {}) =>
		createNode({
			...options,
			...(indexedDB && {
				persistence: createIndexedDBPersistence({db: indexedDB}),
			}),
		}),
});
