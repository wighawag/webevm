/**
 * measure-history-size.mjs: what one block's `stateHistory` undo record weighs
 * when the block only CALLS a contract, on the default engine and on revm, and
 * what a whole dump weighs once 64 blocks of history are held.
 *
 *   pnpm install   # also builds packages/webevm/dist, which this reads
 *   node docs/spikes/revm-history-records-carry-called-code/measure-history-size.mjs
 *
 * The contract is synthetic so the script needs no compiler: `CODE_SIZE` bytes
 * of runtime code (the EIP-170 ceiling by default, pass another size as the
 * first argument) whose only path is `slot0 += 1`. Deployed once, then called
 * once per block (auto mining), 70 blocks, with `stateHistory: {blocks: 64}`.
 * A call changes one slot and two accounts, so a record that grows with the
 * callee's code size is carrying the code.
 *
 * Exits non-zero if a call-only block's record on either engine holds a code
 * entry, or if the two engines' records differ in anything but key order, so the
 * bug is a red run.
 * Numbers and their reading: ./measurements.md.
 */
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

// Everything is imported from the package's OWN resolution.
const NODE_PKG = new URL('../../../packages/webevm/', import.meta.url);
const require = createRequire(new URL('package.json', NODE_PKG));
const {privateKeyToAccount} = await import(
	pathToFileURL(require.resolve('viem/accounts')).href
);
const {createNode} = await import(new URL('dist/index.js', NODE_PKG).href);
const {createRevmEngine} = await import(new URL('dist/revm.js', NODE_PKG).href);

const CODE_SIZE = Number(process.argv[2] ?? 24576);
const HISTORY = 64;
const CALL_BLOCKS = 70;
const CHAIN_ID = 31337;

const hex = (n, bytes) => n.toString(16).padStart(bytes * 2, '0');
// PUSH1 1, PUSH1 0, SLOAD, ADD, PUSH1 0, SSTORE, STOP, then STOPs to CODE_SIZE.
const RUNTIME = '600160005401600055'.padEnd(CODE_SIZE * 2, '0');
// PUSH2 size, PUSH2 15, PUSH1 0, CODECOPY, PUSH2 size, PUSH1 0, RETURN: 15 bytes.
const INIT =
	`61${hex(CODE_SIZE, 2)}61000f60003961${hex(CODE_SIZE, 2)}6000f3` + RUNTIME;

const account = privateKeyToAccount('0x' + '11'.repeat(32));
const wasm = readFileSync(require.resolve('revm-wasm/revm.wasm'));

async function run(engineName) {
	const node = await createNode({
		chainId: CHAIN_ID,
		miningConfig: {type: 'auto'},
		stateHistory: {blocks: HISTORY},
		initialBalances: {[account.address]: 10n ** 24n},
		// Pinned, so the two engines mine the same chain and their dumps compare.
		blockEnv: {timestamp: 1_700_000_000n},
		...(engineName === 'revm' ? {engine: await createRevmEngine({wasm})} : {}),
	});
	let nonce = 0;
	const send = async (tx) => {
		const raw = await account.signTransaction({
			chainId: CHAIN_ID,
			type: 'eip1559',
			nonce: nonce++,
			maxFeePerGas: 2_000_000_000n,
			maxPriorityFeePerGas: 0n,
			...tx,
		});
		const receipt = await node.request({
			method: 'eth_sendRawTransactionSync',
			params: [raw],
		});
		if (receipt.status !== '0x1') throw new Error('transaction failed');
		return receipt;
	};
	const size = (v) => JSON.stringify(v).length;

	const deployed = await send({data: `0x${INIT}`, gas: 8_000_000n});
	const contract = deployed.contractAddress;
	const afterDeploy = await node.dumpState();

	const dumpAt = {};
	for (let i = 1; i <= CALL_BLOCKS; i++) {
		await send({to: contract, data: '0x', gas: 100_000n});
		if (i === 3 || i === HISTORY - 1 || i === CALL_BLOCKS)
			dumpAt[i] = await node.dumpState();
	}
	const last = dumpAt[CALL_BLOCKS];
	const records = last.history;
	// Every retained record is a call-only block by now (the deploy fell out).
	const callRecord = records[records.length - 1];
	const out = {
		engine: node.engine.id,
		codeBytes: (last.code[contract.toLowerCase()].length - 2) / 2,
		recordsHeld: records.length,
		callRecordBytes: size(callRecord),
		callRecordCodeEntries: Object.keys(callRecord.code ?? {}).length,
		historyBytes: size(records),
		dumpBytes: size(last),
		dumpBytesAfterDeploy: size(afterDeploy),
		dumpBytesAfter3Calls: size(dumpAt[3]),
		history: records,
	};
	await node.dispose();
	return out;
}

const results = [];
for (const engineName of ['default', 'revm']) {
	const {history, ...r} = await run(engineName);
	results.push({history, ...r});
	console.log(JSON.stringify(r));
}
const [def, revm] = results;
const kb = (n) => (n / 1024).toFixed(1) + ' KB';
console.log(
	`\ncall-only block's record: default ${def.callRecordBytes} B, revm ${revm.callRecordBytes} B`,
);
console.log(
	`history of ${revm.recordsHeld} blocks: default ${kb(def.historyBytes)}, revm ${kb(revm.historyBytes)}`,
);
console.log(
	`whole dump at ${CALL_BLOCKS} call blocks: default ${kb(def.dumpBytes)}, revm ${kb(revm.dumpBytes)}`,
);

let failed = false;
for (const r of results)
	if (r.callRecordCodeEntries !== 0) {
		failed = true;
		console.error(
			`FAIL: on ${r.engine}, a block that only CALLS the contract recorded ` +
				`${r.callRecordCodeEntries} code entr${r.callRecordCodeEntries === 1 ? 'y' : 'ies'} (${r.callRecordBytes} B per block)`,
		);
	}
// Key-sorted: the engines write a block's keys in different orders (revm's
// commit goes by address), which is not a difference in what is recorded.
const canonical = (v) =>
	JSON.stringify(v, (_k, x) =>
		x && typeof x === 'object' && !Array.isArray(x)
			? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
			: x,
	);
if (canonical(def.history) !== canonical(revm.history)) {
	failed = true;
	console.error("FAIL: the two engines' undo records differ");
}
process.exit(failed ? 1 : 0);
