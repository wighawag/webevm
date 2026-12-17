/**
 * hidden-fleets-repro.mjs: conquest's repro of the bug (spike 8 of
 * `conquest-bootstrap-spikes`, `spikes/8-embedded-table/scripts/revm-history-repro.mjs`
 * on branch `spike/embedded-table`), pointed at THIS checkout's
 * `packages/webevm/dist` instead of a published webevm, and run for 70 call blocks
 * instead of 3 so the 64-block window is full.
 *
 * It needs that spike's compiled game, which this repository does not carry:
 *
 *   # in a checkout of conquest-bootstrap-spikes, branch spike/embedded-table
 *   cd spikes/8-embedded-table && node scripts/contracts.ts   # forge, solc 0.8.28
 *   # here
 *   pnpm install
 *   node docs/spikes/revm-history-records-carry-called-code/hidden-fleets-repro.mjs \
 *     /path/to/spikes/8-embedded-table/generated/HiddenFleets.json
 *
 * The self-contained measurement is ./measure-history-size.mjs; this one exists so
 * the figures can be compared with the ones conquest measured. See ./measurements.md.
 */
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

const artifactPath = process.argv[2];
if (!artifactPath) {
	console.error('usage: node hidden-fleets-repro.mjs <generated/HiddenFleets.json>');
	process.exit(2);
}
const art = JSON.parse(readFileSync(artifactPath, 'utf8'));

const NODE_PKG = new URL('../../../packages/webevm/', import.meta.url);
const require = createRequire(new URL('package.json', NODE_PKG));
const fromPackage = (id) => import(pathToFileURL(require.resolve(id)).href);
const {createNode} = await import(new URL('dist/index.js', NODE_PKG).href);
const {createRevmEngine} = await import(new URL('dist/revm.js', NODE_PKG).href);
const {createWalletClient, createPublicClient, custom, defineChain, zeroAddress} =
	await fromPackage('viem');
const {privateKeyToAccount} = await fromPackage('viem/accounts');

const CALLS = 70;
for (const engineName of ['default', 'revm']) {
	const acc = privateKeyToAccount('0x' + '11'.repeat(32));
	const node = await createNode({
		chainId: 31337,
		miningConfig: {type: 'auto'},
		stateHistory: {blocks: 64},
		initialBalances: {[acc.address]: 10n ** 24n},
		...(engineName === 'revm'
			? {
					engine: await createRevmEngine({
						wasm: readFileSync(require.resolve('revm-wasm/revm.wasm')),
					}),
				}
			: {}),
	});
	const chain = defineChain({
		id: 31337,
		name: 'x',
		nativeCurrency: {name: 'E', symbol: 'E', decimals: 18},
		rpcUrls: {default: {http: ['http://x']}},
	});
	const transport = custom({request: (a) => node.request(a)});
	const wallet = createWalletClient({account: acc, chain, transport});
	const client = createPublicClient({chain, transport});
	const hash = await wallet.deployContract({
		abi: art.abi,
		bytecode: art.bytecode,
		gas: 8000000n,
		args: [
			{
				startTime: 0n,
				commitPhaseDuration: 0n,
				revealPhaseDuration: 0n,
				time: zeroAddress,
				actionsPerReveal: 16n,
				cyclePolicy: 1,
			},
			{
				genesis: '0x' + '00'.repeat(32),
				publicArrival: false,
				landingAfterReveals: false,
				tieByList: false,
				maxDelay: 3,
				distancePerCycle: 10,
				admin: acc.address,
			},
		],
	});
	const receipt = await client.getTransactionReceipt({hash});
	const out = {engine: node.engine.id};
	for (let i = 0; i < CALLS; i++) {
		await wallet.writeContract({
			address: receipt.contractAddress,
			abi: art.abi,
			functionName: 'touch',
			args: [BigInt(i)],
			gas: 400000n,
		});
		if (i === 2 || i === CALLS - 1) {
			const d = await node.dumpState();
			const last = d.history.at(-1);
			out[`after${i + 1}Calls`] = {
				dumpBytes: JSON.stringify(d).length,
				historyBytes: JSON.stringify(d.history).length,
				records: d.history.length,
				lastRecordBytes: JSON.stringify(last).length,
				codeEntriesInLastRecord: Object.keys(last.code).length,
			};
		}
	}
	out.codeBytes = (await client.getCode({address: receipt.contractAddress})).length / 2 - 1;
	console.log(JSON.stringify(out));
	await node.dispose();
}
