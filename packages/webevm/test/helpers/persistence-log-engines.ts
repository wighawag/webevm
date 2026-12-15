/**
 * persistence-log-engines.ts: a persistence log ACROSS ENGINES (ADR 0019), run
 * from ./cut-revm.ts, the one bundle that carries both. The two engines are
 * held to the same gas and the same results by the gate, so a log written on
 * one replays on the other to the same chain, both ways. And a log written by
 * an engine that EXECUTES DIFFERENTLY (here: revm reporting one more gas per
 * transaction, the smallest difference a different execution version could
 * make) is refused rather than replayed into a different chain: the block
 * hash does not see it, the receipts digest does.
 */
import {createNode, type Engine, type SlimNode} from '../../src/index.js';
import type {EngineFactory} from './conformance.js';
import {
	MemoryLog,
	SCENARIO,
	canonical,
	firstDifference,
	fingerprint,
	runScenario,
	scenarioOptions,
	walletFor,
} from './persistence-log-scenario.js';

const HISTORY = 16;

/**
 * The fingerprint without the dump's raw undo log, key-sorted. Across engines
 * the undo records differ without a value differing: revm's commit re-deposits
 * each called contract's code (work/notes/observations/
 * revms-commit-re-deposits-the-callees-code-on-every-call.md), so its records
 * carry code entries equal to what was there. What the log is FOR is still
 * compared: the point reads at every block of the window (`history`).
 */
function withoutUndoLog(f: Record<string, unknown>) {
	const {history: _undo, ...dump} = f.dump as Record<string, unknown>;
	return canonical({...f, dump});
}

const rpcPart = (f: Record<string, unknown>) => ({
	blocks: f.blocks,
	receipts: f.receipts,
	txs: f.txs,
	logs: f.logs,
	history: f.history,
});

/** `inner`, reporting one more gas for every transaction it executes. */
function skewed(inner: Engine): Engine {
	return new Proxy(inner, {
		get(target, prop, receiver) {
			if (prop === 'transact')
				return async (req: Parameters<Engine['transact']>[0]) => {
					const r = await target.transact(req);
					return {...r, gasUsed: r.gasUsed + 1n};
				};
			const v = Reflect.get(target, prop, receiver);
			return typeof v === 'function' ? v.bind(target) : v;
		},
	});
}

export async function runPersistenceLogEngineChecks(makeRevm: EngineFactory) {
	const make = async (
		mem: MemoryLog,
		engine: Engine | undefined,
	): Promise<SlimNode> =>
		createNode({
			...scenarioOptions(),
			persistence: mem,
			...(engine ? {engine} : {}),
		});
	const fp = (n: SlimNode) => fingerprint(n, {historyBlocks: HISTORY});

	async function across(
		writer: () => Promise<Engine | undefined>,
		reader: () => Promise<Engine | undefined>,
	) {
		const mem = new MemoryLog({snapshotEvery: 1_000_000});
		const a = await make(mem, await writer());
		await runScenario({node: a, wallet: walletFor(a)});
		const b = await make(mem.fork(), await reader());
		const out = {
			writer: a.engine.id,
			reader: b.engine.id,
			diff: firstDifference(
				withoutUndoLog(await fp(a)),
				withoutUndoLog(await fp(b)),
			),
			// ...and what the RPC serves (blocks, receipts, transactions, logs) is
			// byte for byte the same.
			rpcDiff: firstDifference(rpcPart(await fp(a)), rpcPart(await fp(b))),
		};
		await a.dispose();
		await b.dispose();
		return out;
	}

	const defaultToRevm = await across(async () => undefined, makeRevm);
	const revmToDefault = await across(makeRevm, async () => undefined);

	// Written by revm as it is, replayed by a revm that executes differently.
	const mem = new MemoryLog({snapshotEvery: 1_000_000});
	const a = await make(mem, await makeRevm());
	await runScenario(
		{node: a, wallet: walletFor(a)},
		undefined,
		SCENARIO.slice(0, 3),
	);
	await a.dispose();
	const before = mem.durable();
	let differentExecution = 'DID NOT REFUSE';
	try {
		const b = await make(mem, skewed(await makeRevm()));
		await b.dispose();
	} catch (e) {
		differentExecution = String((e as Error)?.message ?? e);
	}
	return {
		defaultToRevm,
		revmToDefault,
		differentExecution,
		untouched: mem.durable() === before,
	};
}
