/** The worker module a consumer writes for `traceFailures`: see ../../src/worker-client.ts. */
import wasm from 'revm-wasm/revm.wasm'; // evm2's, as ../wasm-engine-under-test.ts bundles it
import {createNode} from '../../src/node.js';
import {createRevmEngine} from '../../src/revm.js';
import {traceFailures} from '../../src/trace-failures.js';
import {exposeNode} from '../../src/worker-host.js';

exposeNode({
	createEngine: () => createRevmEngine({wasm}),
	createNode: (options) =>
		createNode({...options, traceFailures: traceFailures()}),
});
