/** The page of ../undo-log-transactions.spec.ts. */
import {
	captureEnv,
	type CodeUnderTest,
	type RunResult,
} from 'playwright-browser-harness/contract';
import {hexToBytes} from 'viem';
import evm2 from 'evm2-wasm/evm2.wasm';
import {createEvm2Engine} from '../../src/evm2.js';
import {createNode} from '../../src/node.js';
import type {NodeOptions, SerializedState, SlimNode} from '../../src/types.js';
import {
	COUNTS,
	memoryLog,
	readsOf,
	runUndoLogScenario,
	undoLogOptions,
} from './undo-log-scenario.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const askOf =
	(node: SlimNode) =>
	(method: string, ...params: unknown[]): Promise<any> =>
		node.request({method, params});
/** Keys sorted: the two engines write accounts in another order. */
const canonical = (value: any): any =>
	value === null || typeof value !== 'object'
		? value
		: Array.isArray(value)
			? value.map(canonical)
			: Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((key) => [key, canonical(value[key])]),
				);
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** Each block's record: slot 0 before the block, and before its transactions. */
const recordsOf = ({history}: SerializedState) =>
	history!.map((record) => {
		const {number, transactions, storage} = record;
		const slot0 = (of: typeof storage) =>
			Number(Object.values(of[COUNTS] ?? {})[0] ?? 0);
		return [
			number,
			slot0(storage),
			transactions === undefined || transactions === 'same'
				? (transactions ?? 'unknown')
				: slot0(transactions.storage),
		];
	});
const withoutNewFields = (state: SerializedState) => {
	const plain = copy(state);
	for (const record of plain.history!) {
		delete record.transactions;
		delete record.engine;
	}
	return plain;
};

async function check(engine: string, saved: any) {
	const make = async (options: NodeOptions = {}) =>
		createNode({
			...undoLogOptions(saved.chain),
			...(engine === 'evm2' && {engine: await createEvm2Engine({wasm: evm2})}),
			...options,
		});
	const out: Record<string, unknown> = {};

	const node = await make();
	await runUndoLogScenario(askOf(node), saved.chain);
	const dump = await node.dumpState();
	out.records = recordsOf(dump);
	out.reads = await readsOf(askOf(node));
	// but for the new fields, what 0.18 saved
	out.sameDump =
		JSON.stringify(canonical(withoutNewFields(dump))) ===
		JSON.stringify(canonical(saved.dump));
	const id = await askOf(node)('evm_snapshot');
	await askOf(node)('eth_sendRawTransaction', saved.chain.raws[4]);
	await askOf(node)('evm_revert', id);
	out.reverted = recordsOf(await node.dumpState());

	const loaded = await make();
	await loaded.loadState(copy(saved.dump));
	out.loadedReads = await readsOf(askOf(loaded));
	out.loaded = recordsOf(await loaded.dumpState());
	await askOf(loaded)('eth_sendRawTransaction', saved.chain.raws[4]);
	out.loadedThenMined = recordsOf(await loaded.dumpState()).at(-1);

	// the log of 0.18: its blocks are mined again, by this one
	const log = copy(saved.log);
	for (const {transactions} of log.records)
		for (const tx of transactions ?? []) tx.raw = hexToBytes(tx.raw);
	const fromLog = await make({
		persistence: memoryLog(log).adapter as any,
	});
	out.fromLogReads = await readsOf(askOf(fromLog));
	out.fromLog = recordsOf(await fromLog.dumpState());

	// and a base dump of this one, whose head has a cheat of its own and one after it
	const store = memoryLog();
	const first = await make({
		persistence: {...store.adapter, compactEvery: 1} as any,
	});
	await runUndoLogScenario(askOf(first), saved.chain);
	await first.dispose();
	const again = await make({persistence: store.adapter as any});
	out.fromBase = recordsOf(await again.dumpState());
	out.fromBaseReads = await readsOf(askOf(again));

	// a block that failed after its first transaction: what that one wrote is not of the next
	const manual = await make({miningConfig: {type: 'manual'}});
	const ask = askOf(manual);
	await ask('evm_setCode', COUNTS, '0x5f54600101805f555f5260205ff3');
	await ask('eth_sendRawTransaction', saved.chain.raws[0]);
	// a nonce that never comes: the block is refused, with the first one's writes left
	await ask('eth_sendRawTransaction', saved.chain.raws[2]);
	out.refused = await manual.mine().then(
		() => 'mined',
		(e) => e.message.slice(0, 14),
	);
	await ask('eth_sendRawTransaction', saved.chain.raws[1]);
	await manual.mine();
	out.afterRefused = recordsOf(await manual.dumpState());
	for (const n of [node, loaded, fromLog, again, manual]) await n.dispose();
	return out;
}

const cut: CodeUnderTest = {
	name: 'webevm: the undo log',
	async run(ctx): Promise<RunResult> {
		const errors: string[] = [];
		const results: Record<string, unknown> = {};
		try {
			const {engine, saved} = ctx.params as any;
			results.undoLog = await check(engine, saved);
		} catch (e) {
			errors.push(String((e as Error)?.stack ?? e));
		}
		return {results, timings: [], errors, env: captureEnv()};
	},
};
export default cut;
