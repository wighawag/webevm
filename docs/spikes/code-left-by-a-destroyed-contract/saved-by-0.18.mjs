// Writes packages/webevm/test/fixtures/left-code-saved-by-0.18.json: chains that webevm 0.18.0 saved with
// code left by a destroyed contract or a removed delegation, and what their player had. In a folder where
// webevm@0.18.0, evm2-wasm@0.2.0 and viem are installed:
//   node --experimental-strip-types /path/to/saved-by-0.18.mjs
import {readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {leftCodeOptions, pastOf, seenIn, stepsOf, store} from '../../../packages/webevm/test/helpers/left-code-scenario.ts';

const from = createRequire(join(process.cwd(), 'noop.js'));
const load = (name) => import(pathToFileURL(from.resolve(name)).href);
const {createNode} = await load('webevm');
const {createEvm2Engine} = await load('webevm/evm2');
const wasm = readFileSync(from.resolve('evm2-wasm/evm2.wasm'));

// each list of steps is one visit; the base dump is written after the first
const child = ['set up', 'make and destroy'];
const delegation = ['set up', 'delegate and take it back'];
const CASES = [
	{name: 'a destroyed contract, then looked at', visits: [child, ['+', 'look at the child', 'a transfer']]},
	{name: 'a destroyed contract, then a transfer, with roots', computeStateRoot: true, visits: [child, ['+', 'a transfer']]},
	{name: 'a destroyed contract that came back at a reload', visits: [child, ['+', 'a transfer'], ['look at the child']]},
	{name: 'a removed delegation, then looked at', engine: 'evm2', visits: [delegation, ['+', 'look at the delegator']]},
	{name: 'a removed delegation that came back at a reload', engine: 'evm2', visits: [delegation, ['+', 'a transfer'], ['look at the delegator']]},
	{name: 'a removed delegation, whose hash is stored, with roots', engine: 'evm2', computeStateRoot: true, visits: [delegation, ['+', 'store the code hash of the delegator']]},
	{name: 'a removed delegation, whose hash is stored', engine: 'evm2', visits: [delegation, ['+', 'store the code hash of the delegator']]},
	{name: 'a removed delegation, and nothing after', engine: 'evm2', visits: [delegation]},
];
const bytes = (key, value) => (value instanceof Uint8Array ? `0x${Buffer.from(value).toString('hex')}` : value);
const chains = [];
for (const {name, engine = 'default', computeStateRoot = false, visits} of CASES) {
	const log = {...store(), compactWhenIdle: {afterMs: 300, minRecords: 1}};
	const open = async () =>
		createNode({
			...leftCodeOptions,
			computeStateRoot,
			stateHistory: {blocks: 8},
			persistence: log,
			...(engine === 'evm2' && {engine: await createEvm2Engine({wasm})}),
		});
	let node = await open();
	for (const [i, [first, ...rest]] of visits.entries()) {
		const goesOn = first === '+';
		if (i > 0 && !goesOn) {
			await node.dispose();
			node = await open();
		}
		await stepsOf((method, ...params) => node.request({method, params}))(...(goesOn ? rest : [first, ...rest]));
		// idle once, so that 0.18 writes its base dump with the code in it
		if (i === 0) await new Promise((resolve) => setTimeout(resolve, 600));
	}
	const seen = seenIn(await node.dumpState());
	const past = await pastOf((method, ...params) => node.request({method, params}));
	await node.dispose();
	const saved = structuredClone(log.held);
	const in018 = await open().then(
		async (again) => (seenIn(await again.dumpState()) === seen ? 'as it was' : 'different'),
		() => 'refused',
	);
	console.log(name, '| records after the base dump:', saved.records.length, '| 0.18 opens it:', in018);
	chains.push({name, engine, computeStateRoot, in018, seen, past, store: JSON.parse(JSON.stringify(saved, bytes))});
}
writeFileSync(new URL('../../../packages/webevm/test/fixtures/left-code-saved-by-0.18.json', import.meta.url), `${JSON.stringify(chains, null, '\t')}\n`);
process.exit();
