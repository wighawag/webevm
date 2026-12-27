/** The page of ../left-code.spec.ts. */
import {
	captureEnv,
	type CodeUnderTest,
	type RunResult,
} from 'playwright-browser-harness/contract';
import {hexToBytes} from 'viem';
import evm2 from 'evm2-wasm/evm2.wasm';
import revm from 'revm-wasm/revm.wasm';
import {createEvm2Engine} from '../../src/evm2.js';
import {createNode} from '../../src/node.js';
import {createRevmEngine} from '../../src/revm.js';
import type {Engine, NodeOptions, SlimNode} from '../../src/types.js';
import {
	CHILD,
	DELEGATOR,
	leftCodeOptions,
	pastOf,
	NO_CODE,
	seenIn,
	stepsOf,
	store,
} from './left-code-scenario.js';
import {random} from './random-programs.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const ENGINES: Record<string, () => Promise<Engine | undefined>> = {
	default: async () => undefined,
	revm: () => createRevmEngine({wasm: revm}),
	evm2: () => createEvm2Engine({wasm: evm2}),
};
const askOf =
	(node: SlimNode) =>
	(method: string, ...params: unknown[]): Promise<any> =>
		node.request({method, params});
/** The addresses with code and no account for it. */
const leftIn = ({accounts, code}: any) =>
	Object.keys(code).filter(
		(a) => !accounts[a] || (code[a] !== '0x' && accounts[a].endsWith(NO_CODE)),
	);
const seen = async (node: SlimNode) => seenIn(await node.dumpState());

async function check(engine: string, saved: any[], seeds: number) {
	const make = async (more: NodeOptions = {}, on = engine) => {
		const made = await ENGINES[on]();
		return createNode({
			...leftCodeOptions,
			...(made && {engine: made}),
			...more,
		});
	};
	const out: Record<string, unknown> = {};

	// ---- where it happens: the code goes with the account ----
	{
		const node = await make({
			computeStateRoot: true,
			stateHistory: {blocks: 8},
		});
		const play = stepsOf(askOf(node));
		await play('set up', 'make and destroy', 'delegate and take it back');
		const id = await askOf(node)('evm_snapshot');
		const codes = async (n: SlimNode) => [
			await askOf(n)('eth_getCode', CHILD, 'latest'),
			await askOf(n)('eth_getCode', DELEGATOR, 'latest'),
			// a past block, where the delegation was there
			((await askOf(n)('eth_getCode', DELEGATOR, '0x2')) as string).slice(0, 8),
		];
		const before = [await seen(node), await node.getStateRoot()];
		const same = async (n: SlimNode) =>
			JSON.stringify([await seen(n), await n.getStateRoot()]) ===
			JSON.stringify(before);
		const loaded = await make({
			computeStateRoot: true,
			stateHistory: {blocks: 8},
		});
		await loaded.loadState(await node.dumpState());
		out.source = {
			left: leftIn(await node.dumpState()),
			codes: await codes(node),
			loaded: [await same(loaded), await codes(loaded)],
			reverted: [
				await play('look at the child').then(() =>
					askOf(node)('evm_revert', id),
				),
				await same(node),
				await codes(node),
			],
		};
		for (const n of [node, loaded]) await n.dispose();
	}

	// ---- random visits: each finds what the one before it left ----
	{
		const wrong: string[] = [];
		let visits = 0;
		for (let seed = 1; seed <= seeds; seed++) {
			const next = random(seed);
			const pick = <T>(list: readonly T[]) =>
				list[Math.floor(next() * list.length)];
			const log = store(undefined, pick([1, 2, 3, 5, 1000]));
			const options = {
				computeStateRoot: next() < 0.5,
				...(next() < 0.5 && {stateHistory: {blocks: 4}}),
				persistence: log as any,
			};
			let last: string | undefined;
			for (let visit = 0; visit < 4; visit++) {
				visits++;
				let node: SlimNode;
				try {
					node = await make(options);
				} catch (e) {
					wrong.push(`seed ${seed}: ${(e as Error).message.slice(0, 200)}`);
					break;
				}
				if (last !== undefined && (await seen(node)) !== last)
					wrong.push(`seed ${seed}: visit ${visit} is different`);
				const play = stepsOf(askOf(node));
				if (visit === 0) await play('set up');
				for (let n = 0; n < 4; n++)
					await play(
						pick([
							'make and destroy',
							'delegate and take it back',
							'a transfer',
							'look at the child',
							'look at the delegator',
						]),
					);
				last = await seen(node);
				if (leftIn(await node.dumpState()).length > 0)
					wrong.push(`seed ${seed}: code was left`);
				await node.dispose();
			}
		}
		out.random = {visits, wrong};
	}

	// ---- what 0.18 saved ----
	const from018: Record<string, unknown> = {};
	const mine = saved.filter((s) => s.engine === engine);
	for (const one of mine.filter((s) => s.store.records.length > 0)) {
		const records = one.store.records.map((r: any) =>
			r.kind === 'block'
				? {
						...r,
						transactions: r.transactions.map((t: any) => ({
							...t,
							raw: hexToBytes(t.raw),
						})),
					}
				: r,
		);
		const log = store({...one.store, records});
		const open = async (persistence: any = log) =>
			make({
				computeStateRoot: one.computeStateRoot,
				stateHistory: {blocks: 8},
				persistence,
			});
		const said: string[] = [];
		const {warn} = console;
		console.warn = (text: string) => said.push(text);
		const node = await open();
		console.warn = warn;
		const opened = (await seen(node)) === one.seen;
		const past =
			JSON.stringify(await pastOf(askOf(node))) === JSON.stringify(one.past);
		// saved with state roots, opened without: they still say which reading is right
		const plain = one.computeStateRoot
			? await make({persistence: store({...one.store, records}) as any})
			: undefined;
		// (its blocks have no root, so: the accounts and the storage)
		const state = (json: string) =>
			JSON.stringify(JSON.parse(json).slice(0, 2));
		const openedPlain = plain && state(await seen(plain)) === state(one.seen);
		await plain?.dispose();
		const writes = [log.writes];
		// then it goes on, on a base dump of its own, and is the same at the next visits
		await stepsOf(askOf(node))(
			'make and destroy',
			'a transfer',
			'look at the child',
		);
		writes.push(log.writes);
		const after = await seen(node);
		const left = leftIn(await node.dumpState());
		await node.dispose();
		const again = await open();
		const sameAgain = (await seen(again)) === after;
		await again.dispose();
		// a log that is damaged opens in no reading, and is not touched
		const last = records.at(-1);
		const broken = store({
			...one.store,
			records: records.with(-1, {...last, outcome: `0x${'00'.repeat(32)}`}),
		});
		const refused = await open(broken).then(
			() => 'opened',
			(e) => e.message as string,
		);
		from018[one.name] = {
			opened,
			...(plain && {openedPlain}),
			past,
			warned: said.length,
			writes,
			marked: log.held.base.leavesNoCode,
			left,
			sameAgain,
			refused,
			untouched: broken.writes === 0,
		};
	}
	out.from018 = from018;
	// a base dump with nothing after it, and the same as a dump
	for (const one of mine.filter((s) => s.store.records.length === 0)) {
		const options = {stateHistory: {blocks: 8}};
		const fromLog = await make({
			...options,
			persistence: store(one.store) as any,
		});
		const fromDump = await make(options);
		await fromDump.loadState(one.store.base);
		out.alone = await Promise.all(
			[fromLog, fromDump].map(async (node) => [
				(await seen(node)) === one.seen,
				JSON.stringify(await pastOf(askOf(node))) === JSON.stringify(one.past),
				await askOf(node)('eth_getCode', DELEGATOR, 'latest'),
			]),
		);
		for (const n of [fromLog, fromDump]) await n.dispose();
	}

	// ---- a dump written by hand, with the addresses in other letters ----
	{
		const node = await make();
		await askOf(node)('evm_setCode', `0x${'ab'.repeat(20)}`, '0x6001');
		const dump = await node.dumpState();
		const other = await make();
		await other.loadState({
			...dump,
			code: Object.fromEntries(
				Object.entries(dump.code).map(([a, c]) => [
					`0x${a.slice(2).toUpperCase()}`,
					c,
				]),
			),
		});
		out.byHand = await askOf(other)(
			'eth_getCode',
			`0x${'ab'.repeat(20)}`,
			'latest',
		);
		for (const n of [node, other]) await n.dispose();
	}
	return out;
}

const cut: CodeUnderTest = {
	name: 'webevm: code and its account',
	async run(ctx): Promise<RunResult> {
		const errors: string[] = [];
		const results: Record<string, unknown> = {};
		try {
			const {engine, saved, seeds} = ctx.params as any;
			results.leftCode = await check(engine, saved, seeds);
		} catch (e) {
			errors.push(String((e as Error)?.stack ?? e));
		}
		return {results, timings: [], errors, env: captureEnv()};
	},
};
export default cut;
