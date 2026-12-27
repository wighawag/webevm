/**
 * debug-trace.ts: runs in the browser PAGE. `createNode({debugTrace})` through the
 * public surface: `debug_traceTransaction` and `debug_traceCall` (ADR 0024). What they
 * must say is in ../debug-trace-expected.ts.
 */
import {getContractAddress} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {readTrace} from 'evm-wasm-loader';
import {createNode} from '../../src/node.js';
import {debugTracer} from '../../src/debug-trace.js';
import {createEvm2Engine} from '../../src/evm2.js';
import {createIndexedDBPersistence} from '../../src/persistence.js';
import type {
	Engine,
	NodeOptions,
	SerializedState,
	SlimNode,
} from '../../src/types.js';
import {digestOf, TRACE_CONFIGS} from './trace-digest.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Hex = `0x${string}`;

export interface TraceTestWorld {
	makeEngine: () => Promise<Engine | undefined>;
	evm2: Uint8Array;
}

const at = (n: string) => `0x${n.padStart(40, '0')}` as Hex;
const sender = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const other = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const slot = (n: number | bigint) =>
	`0x${n.toString(16).padStart(64, '0')}` as Hex;

/** SLOAD(0), POP, STOP: what it read shows in a trace, and nowhere else. */
const READS = at('a1');
/** SSTORE(0, SLOAD(0) + 1), and returns the new value. */
const COUNTS = at('a2');
const COUNTS_CODE = '0x5f54600101805f555f5260205ff3';
/** Loops as many times as its calldata says, with a word in memory. */
const LOOPS = at('a3');
const LOOPS_CODE = '0x5f355b6001900380805f5260025700';
/** CALLs READS, then reverts with 0xaa. */
const FAILS = at('a4');
const FAILS_CODE = `0x5f5f5f5f5f73${READS.slice(2)}5af15060aa5f5360015ffd`;
/** Calls itself with all the gas it has, until it cannot. */
const RECURSES = at('a5');
/** Calls nobody with a megabyte, over and over. */
const HEAVY = at('a6');
const CODE: Record<string, string> = {
	[READS]: '0x5f545000',
	[COUNTS]: COUNTS_CODE,
	[LOOPS]: LOOPS_CODE,
	[FAILS]: FAILS_CODE,
	[RECURSES]: '0x5f5f5f5f5f305af100',
	[HEAVY]: '0x5b5f5f620fffff5f5f60ff5af1505f56',
};

/** Asks with the config that a refusal gives, until there is an answer. */
async function followAdvice(
	request: (config: object) => Promise<unknown>,
	config: object,
): Promise<string> {
	for (let tries = 1; tries < 5; tries++) {
		try {
			await request(config);
			return `answered at ${tries}`;
		} catch (e) {
			const [, next] =
				/Ask with this config instead: (\{.*?\})(?:,|\.)(?: |$)/.exec(
					(e as Error).message,
				) ?? [];
			if (!next) return (e as Error).message;
			config = JSON.parse(next);
		}
	}
	return 'never answered';
}

const said = (promise: Promise<unknown>) =>
	promise.then(
		() => 'no error',
		(e) => `${e.code} ${e.message}`,
	);

export async function runDebugTrace(
	{makeEngine, evm2}: TraceTestWorld,
	fixture: any,
) {
	const debugTrace = () => debugTracer({wasm: evm2});
	const make = async (options: NodeOptions = {}) => {
		const engine = await makeEngine();
		return createNode({
			chainId: 31337,
			stateHistory: {blocks: 16},
			initialBalances: {
				[sender.address]: 10n ** 21n,
				[other.address]: 10n ** 21n,
			},
			debugTrace,
			...(engine && {engine}),
			...options,
		});
	};
	const ask = (node: SlimNode, method: string, ...params: unknown[]) =>
		node.request({method, params}) as Promise<any>;
	const trace = (node: SlimNode, hash: Hex, config?: unknown) =>
		ask(node, 'debug_traceTransaction', hash, config);
	const withCode = async (node: SlimNode) => {
		for (const [address, code] of Object.entries(CODE))
			await ask(node, 'evm_setCode', address, code);
		return node;
	};
	const sign = (nonce: number, to: Hex, more: object = {}) =>
		sender.signTransaction({
			chainId: 31337,
			type: 'eip1559',
			nonce,
			to,
			gas: 200_000n,
			maxFeePerGas: 2n * 10n ** 9n,
			maxPriorityFeePerGas: 1n,
			...more,
		} as any);
	const send = async (
		node: SlimNode,
		nonce: number,
		to: Hex,
		more?: object,
	): Promise<Hex> =>
		ask(node, 'eth_sendRawTransaction', await sign(nonce, to, more));
	/** What the SLOAD of {@link READS} found: the top of the stack after it. */
	const readBy = async (node: SlimNode, hash: Hex) => {
		const {structLogs} = await trace(node, hash);
		const i = structLogs.findIndex((s: any) => s.op === 'SLOAD');
		return structLogs[i + 1].stack.at(-1);
	};
	const adviceWorks = (node: SlimNode, hash: Hex, config: object) =>
		followAdvice((c) => trace(node, hash, c), config);
	const out: Record<string, any> = {};

	// ---- against geth, for every transaction of the fixture ----
	{
		const node = await make({
			chainId: fixture.chainId,
			miningConfig: {type: 'manual'},
			stateHistory: {blocks: 100},
			initialBalances: Object.fromEntries(
				fixture.accounts.map((a: string) => [a, 10n ** 24n]),
			),
		});
		const masked = new Set<string>(fixture.accounts);
		const sent: {hash: Hex; name: string; expected: any}[] = [];
		const wrong: unknown[] = [];
		for (const block of fixture.blocks) {
			for (const {name, raw, geth, gasUsed} of block)
				sent.push({
					name,
					expected: {...geth, gasUsed},
					hash: await ask(node, 'eth_sendRawTransaction', raw),
				});
			await node.mine();
		}
		// all of them at the end: each has to go back to its own block
		for (const {hash, name, expected} of sent) {
			const traces: any = {};
			for (const [key, config] of Object.entries(TRACE_CONFIGS))
				traces[key] = await trace(node, hash, config);
			const given: any = {
				...digestOf(traces, masked, at('0')),
				gasUsed: traces.steps.gas,
			};
			for (const key of Object.keys(expected))
				if (JSON.stringify(given[key]) !== JSON.stringify(expected[key]))
					wrong.push({name, key, given: given[key], geth: expected[key]});
		}
		out.geth = {
			count: sent.length,
			steps: sent.reduce((n, s) => n + (s.expected.steps?.count ?? 0), 0),
			wrong,
		};
		await node.dispose();
	}

	// ---- the state a transaction ran on: a cheat just before its block ----
	{
		const node = await withCode(await make());
		await ask(node, 'evm_setStorageAt', READS, slot(0), slot(1));
		const first = await send(node, 0, READS);
		await ask(node, 'evm_setStorageAt', READS, slot(0), slot(2));
		await ask(node, 'evm_setBalance', other.address, '0x7');
		const second = await send(node, 1, READS);
		await ask(node, 'evm_setStorageAt', READS, slot(0), slot(3));
		const reads = async (n: SlimNode) => [
			await readBy(n, first),
			await readBy(n, second),
		];
		const past = async (n: SlimNode) =>
			Promise.all(
				['0x0', '0x1', '0x2'].map((block) =>
					ask(n, 'eth_getStorageAt', READS, '0x0', block),
				),
			);
		const cheats: Record<string, unknown> = {
			here: await reads(node),
			past: await past(node),
		};
		const id = await ask(node, 'evm_snapshot');
		await send(node, 2, COUNTS);
		await ask(node, 'evm_revert', id);
		cheats.reverted = await reads(node);
		const dump: SerializedState = JSON.parse(
			JSON.stringify(await node.dumpState()),
		);
		const loaded = await make();
		await loaded.loadState(dump);
		cheats.loaded = await reads(loaded);
		cheats.loadedPast = await past(loaded);
		// and what comes after the load is told apart too
		await ask(loaded, 'evm_setStorageAt', READS, slot(0), slot(4));
		cheats.afterLoad = await readBy(loaded, await send(loaded, 2, READS));
		// a dump of a webevm that did not tell them apart
		for (const record of dump.history!) delete record.transactions;
		const old = await make();
		await old.loadState(dump);
		cheats.old = await said(trace(old, second));
		cheats.oldPast = await past(old);
		cheats.oldThenMined = await readBy(old, await send(old, 2, READS));
		// and one with no history at all
		delete dump.history;
		const bare = await make();
		await bare.loadState(dump);
		cheats.bare = await said(trace(bare, second));
		out.cheats = cheats;
		for (const n of [node, loaded, old, bare]) await n.dispose();
	}

	// ---- the same through a reload of the log: a base dump, and records after it ----
	{
		const db = `debug-trace-${Math.random()}`;
		const open = () =>
			make({persistence: createIndexedDBPersistence({db}) as any});
		const node = await withCode(await open());
		await ask(node, 'evm_setStorageAt', READS, slot(0), slot(1));
		const first = await send(node, 0, READS);
		await ask(node, 'evm_setStorageAt', READS, slot(0), slot(2));
		const second = await send(node, 1, READS);
		await node.dispose();
		const again = await open();
		out.reloaded = [await readBy(again, first), await readBy(again, second)];
		await again.dispose();
	}

	// ---- blocks mined under one number: only the last one is there ----
	{
		const node = await withCode(await make({blockEnv: {number: 7n}}));
		await ask(node, 'evm_setStorageAt', READS, slot(0), slot(1));
		const first = await send(node, 0, READS);
		await ask(node, 'evm_setStorageAt', READS, slot(0), slot(2));
		const second = await send(node, 1, READS);
		out.sameNumber = [
			await said(trace(node, first)),
			await readBy(node, second),
		];
		await node.dispose();
	}

	// ---- a batch that failed leaves the record of what it ran: that is no transaction ----
	{
		const node = await withCode(
			await make({
				miningConfig: {type: 'manual'},
				genesisTimestamp: 1n,
				blockEnv: {timestamp: 9n}, // so that the two blocks have one hash
			}),
		);
		const lost = await send(node, 0, READS);
		await send(node, 5, READS); // a nonce that never comes
		await node.mine().catch(() => {});
		const mined = await send(node, 1, COUNTS);
		await node.mine();
		out.lost = {
			asked: await said(trace(node, lost)),
			mined: (await trace(node, mined, {limit: 1})).structLogs.length,
		};
		await node.dispose();
	}

	// ---- BLOCKHASH of a number no block has, as each engine answers it ----
	{
		const node = await make({blockEnv: {number: 7n}});
		// SSTORE(0, BLOCKHASH(6)): the block before is 0
		await ask(node, 'evm_setCode', READS, '0x600640805f5500');
		const hash = await send(node, 0, READS);
		const {structLogs} = await trace(node, hash);
		out.blockHash = {
			traced: structLogs[2].stack[0] === '0x0' ? 'zero' : 'a hash',
			same:
				BigInt(structLogs[2].stack[0]) ===
				BigInt(await ask(node, 'eth_getStorageAt', READS, '0x0', 'latest')),
		};
		await node.dispose();
	}

	// ---- what no receipt can tell: all the gas is used, whatever ran ----
	{
		const FACTORY = at('a7');
		// answers 42, or destroys itself when it is given data
		const init =
			'0x60108060095f395ff3' + '3615600757' + '33ff5b602a5f5260205ff3';
		const size = (init.length - 2) / 2;
		const child = getContractAddress({
			opcode: 'CREATE2',
			from: FACTORY,
			salt: slot(0),
			bytecode: init as Hex,
		}).toLowerCase() as Hex;
		const node = await make({hardfork: 'cancun'});
		// makes the child and has it destroy itself, in one transaction
		await ask(
			node,
			'evm_setCode',
			FACTORY,
			`0x7f${init.slice(2).padEnd(64, '0')}5f525f60${size.toString(16)}5f5ff5505f5f60015f5f73${child.slice(2)}5af15000`,
		);
		// calls it, then INVALID
		await ask(
			node,
			'evm_setCode',
			READS,
			`0x60205f5f5f5f73${child.slice(2)}5af150fe`,
		);
		await send(node, 0, FACTORY);
		const burnt = await send(node, 1, READS);
		// a later block touches it too, so that going back restores it
		await ask(
			node,
			'evm_setCode',
			COUNTS,
			`0x5f5f5f5f5f73${child.slice(2)}5af100`,
		);
		await send(node, 2, COUNTS);
		const seen = async (n: SlimNode) => {
			const answer = await said(trace(n, burnt));
			if (answer !== 'no error') return answer;
			const {calls} = await trace(n, burnt, {tracer: 'callTracer'});
			return `the child gave ${calls[0].output ?? 'nothing'}`;
		};
		const loaded = await make({hardfork: 'cancun'});
		await loaded.loadState(await node.dumpState());
		out.destroyed = [await seen(node), await seen(loaded)];
		for (const n of [node, loaded]) await n.dispose();
	}

	// ---- a delegation that was removed: said by diffMode, and not back after a load ----
	{
		const node = await make({hardfork: 'prague'});
		const point = async (nonce: number, address: Hex) =>
			send(node, nonce, READS, {
				type: 'eip7702',
				authorizationList: [
					await other.signAuthorization({chainId: 31337, address, nonce}),
				],
			});
		await point(0, COUNTS);
		const removal = await point(1, `0x${'00'.repeat(20)}`);
		await ask(
			node,
			'evm_setCode',
			READS,
			`0x73${other.address.slice(2)}3f5000`, // EXTCODEHASH
		);
		const asks = await send(node, 2, READS);
		const diff = await trace(node, removal, {
			tracer: 'prestateTracer',
			tracerConfig: {diffMode: true},
		});
		const {code, codeHash} = diff.post[other.address.toLowerCase()];
		const hashSeen = async (n: SlimNode) =>
			(await trace(n, asks)).structLogs[2].stack[0];
		const before = await hashSeen(node);
		const loaded = await make({hardfork: 'prague'});
		await loaded.loadState(await node.dumpState());
		out.undelegated = {code, codeHash, seen: [before, await hashSeen(loaded)]};
		for (const n of [node, loaded]) await n.dispose();
	}

	// ---- block numbers that go down ----
	{
		const first = await withCode(await make({blockEnv: {number: 30n}}));
		await ask(first, 'evm_setStorageAt', READS, slot(0), slot(7));
		const high = await send(first, 0, READS);
		const low = await withCode(await make({blockEnv: {number: 3n}}));
		await low.loadState(await first.dumpState());
		await ask(low, 'evm_setStorageAt', READS, slot(0), slot(8));
		const mined = await send(low, 1, READS);
		out.lowerNumber = [await readBy(low, mined), await said(trace(low, high))];
		for (const n of [first, low]) await n.dispose();
	}

	// ---- mined on one engine, opened on another: as the one that mined it answered ----
	if (!(await makeEngine())) {
		const engine = () => createEvm2Engine({wasm: evm2});
		const code = '0x600640805f5500'; // SSTORE(0, BLOCKHASH(6)), and no block 6
		const node = await make({blockEnv: {number: 7n}});
		await ask(node, 'evm_setCode', READS, code);
		const hash = await send(node, 0, READS);
		const loaded = await make({engine: await engine()});
		await loaded.loadState(await node.dumpState());
		const seen = async (n: SlimNode) =>
			(await trace(n, hash)).structLogs[2].stack[0];
		const db = `debug-trace-${Math.random()}`;
		const saved = (more: NodeOptions = {}) =>
			make({
				...more,
				blockEnv: {number: 7n},
				persistence: createIndexedDBPersistence({db}) as any,
			});
		const first = await saved();
		// one that both engines run alike: the block itself is replayed on the other
		await ask(first, 'evm_setCode', READS, CODE[READS]);
		const plain = await send(first, 0, READS);
		await first.dispose();
		const reopened = await saved({engine: await engine()});
		out.otherEngine = {
			same: (await seen(node)) === (await seen(loaded)),
			replayed: await said(trace(reopened, plain)),
		};
		for (const n of [node, loaded, reopened]) await n.dispose();
	}

	// ---- a trace changes nothing, here or in what is mined after it ----
	{
		const chain = async (traced: boolean) => {
			const node = await withCode(
				await make({genesisTimestamp: 1n, blockEnv: {timestamp: 5n}}),
			);
			const hashes: Hex[] = [];
			for (let i = 0; i < 4; i++) {
				hashes.push(await send(node, i, COUNTS));
				if (!traced) continue;
				for (const hash of hashes)
					for (const config of [
						...Object.values(TRACE_CONFIGS),
						{tracer: 'webevmOutlineTracer'},
						{tracer: 'webevmRecordingTracer'},
					])
						await trace(node, hash, config);
				await ask(node, 'debug_traceCall', {to: COUNTS}, 'pending');
				await said(ask(node, 'debug_traceCall', {to: FAILS}, 'latest'));
			}
			const dump = JSON.stringify(await node.dumpState());
			await node.dispose();
			return dump;
		};
		out.changesNothing = (await chain(true)) === (await chain(false));
	}

	// ---- windows, and the outline ----
	{
		const node = await withCode(await make());
		await ask(node, 'evm_setStorageAt', READS, slot(0), slot(9));
		const hash = await send(node, 0, FAILS);
		const long = await send(node, 1, LOOPS, {data: slot(200)});
		const everything = {enableMemory: true, enableReturnData: true};
		const windows: Record<string, unknown> = {};
		for (const [name, h, size] of [
			['calls', hash, 1],
			['loop', long, 37],
		] as const) {
			const whole = await trace(node, h, everything);
			const joined: unknown[] = [];
			for (let offset = 0; offset < whole.structLogs.length; offset += size)
				joined.push(
					...(await trace(node, h, {...everything, offset, limit: size}))
						.structLogs,
				);
			windows[name] = {
				count: whole.structLogs.length,
				same: JSON.stringify(joined) === JSON.stringify(whole.structLogs),
			};
			const outline = await trace(node, h, {tracer: 'webevmOutlineTracer'});
			const jumped = whole.structLogs.flatMap((s: any, step: number) =>
				/^JUMPI?$/.test(s.op) ? [[step, s.pc]] : [],
			);
			windows[`${name}Outline`] = {
				steps: outline.steps,
				jumpsMatch:
					JSON.stringify(jumped) ===
					JSON.stringify(
						outline.jumps.step.map((s: number, i: number) => [
							s,
							outline.jumps.pc[i],
						]),
					),
				jumps: jumped.length,
				lastPcsMatch: outline.frames.every(
					(f: any) =>
						f.lastPc === undefined ||
						(whole.structLogs[f.endStep - 1].pc === f.lastPc &&
							whole.structLogs[f.firstStep].depth === f.depth),
				),
				frames: outline.frames,
			};
			const recording = await trace(node, h, {
				tracer: 'webevmRecordingTracer',
			});
			// each frame's stack, of which a step says what changed
			const running: string[][] = [];
			const steps: unknown[] = [];
			readTrace(
				{...recording, truncated: false},
				{
					enter: () => void running.push([]),
					exit: () => void running.pop(),
					step({pc, stack}) {
						const depth = running.length;
						const items = running[depth - 1];
						items.splice(stack!.kept, Infinity, ...stack!.items);
						steps.push([depth, pc, [...items].map(BigInt).map(String)]);
					},
				},
			);
			windows[`${name}Recording`] = {
				steps: recording.steps,
				format: recording.format,
				failed: recording.failed === whole.failed,
				isAlone: recording.events.buffer.byteLength === recording.events.length,
				same:
					JSON.stringify(steps) ===
					JSON.stringify(
						whole.structLogs.map((s: any) => [
							s.depth,
							s.pc,
							s.stack.map(BigInt).map(String),
						]),
					),
				bytesPerStep: recording.events.length / recording.steps,
			};
		}
		windows.past = (await trace(node, hash, {offset: 1e6})).structLogs;
		windows.limited = (await trace(node, long, {limit: 3})).structLogs.length;
		out.windows = windows;
		await node.dispose();
	}

	// ---- refusals ----
	{
		const node = await withCode(await make({stateHistory: {blocks: 2}}));
		const first = await send(node, 0, READS);
		for (let i = 1; i < 4; i++) await send(node, i, READS);
		const last = await send(node, 4, READS);
		const call = (config: unknown, tag: unknown = 'latest') =>
			said(ask(node, 'debug_traceCall', {to: READS}, tag, config));
		const plain = await make({debugTrace: undefined});
		const noHistory = await make({stateHistory: undefined});
		let loads = 0;
		const failing = await make({
			debugTrace: async () => {
				if (loads++ === 0) throw new Error('no network');
				return debugTrace();
			},
		});
		const small = await withCode(
			await make({
				debugTrace: () => debugTracer({wasm: evm2, maxItems: 1000}),
			}),
		);
		const long = await send(small, 0, LOOPS, {data: slot(200)});
		const tiny = await make({
			debugTrace: () => debugTracer({wasm: evm2, maxItems: 100}),
		});
		// SLOAD of 200 slots, one after the other
		await ask(tiny, 'evm_setCode', LOOPS, '0x5f355b6001900380545080600257005b');
		const manySlots = await send(tiny, 0, LOOPS, {
			data: slot(200),
			gas: 1_000_000n,
		});
		const honest = await withCode(await make());
		await send(honest, 0, COUNTS);
		const lie = await send(honest, 1, COUNTS);
		const dump: SerializedState = JSON.parse(
			JSON.stringify(await honest.dumpState()),
		);
		dump.receipts[lie].gasUsed = '0x5209';
		await honest.loadState(dump);
		out.refusals = {
			unknown: await said(trace(node, slot(1))),
			tooOld: await said(trace(node, first)),
			noHistory: await said(trace(noHistory, await send(noHistory, 0, READS))),
			// a call at the head needs none
			noHistoryCall: await said(
				ask(noHistory, 'debug_traceCall', {to: READS}, 'latest'),
			),
			noOption: await said(trace(plain, first)),
			javascript: await said(
				trace(node, last, {tracer: '{step: function(){}}'}),
			),
			inherited: await said(trace(node, last, {tracer: 'toString'})),
			limit: await said(trace(node, last, {limit: -1})),
			blockOverrides: await call({blockOverrides: {number: '0x1'}}),
			txIndex: await call({txIndex: '0x0'}),
			badOverride: await call({stateOverrides: {[READS]: {nope: 1}}}),
			oldBlock: await call({}, '0x1'),
			notLoaded: await said(ask(failing, 'debug_traceCall', {to: READS})),
			loadedAfterAll: await said(ask(failing, 'debug_traceCall', {to: READS})),
			tooLarge: await said(trace(small, long)),
			advised: await adviceWorks(small, long, {}),
			advisedPrestate: await adviceWorks(tiny, manySlots, {
				tracer: 'prestateTracer',
			}),
			smallEnough: await said(trace(small, long, {limit: 50})),
			outlined: await said(trace(small, long, {tracer: 'webevmOutlineTracer'})),
			contradictsReceipt: await said(trace(honest, lie)),
			wrongOption: await said(
				make({debugTrace: debugTrace() as any}) as Promise<unknown>,
			),
			unaffordable: await said(
				ask(node, 'debug_traceCall', {to: READS, from: at('99'), value: '0x1'}),
			),
		};
		let threw = false;
		const nothing = await make();
		try {
			void nothing.request({} as any).catch(() => {});
		} catch {
			threw = true;
		}
		out.threw = threw;
		await nothing.dispose();
		for (const n of [node, plain, noHistory, failing, small, tiny, honest])
			await n.dispose();
	}

	// ---- the first trace loads the tracer, and holds up nobody meanwhile ----
	{
		let load = () => {};
		const node = await make({
			debugTrace: async () => {
				await new Promise<void>((resolve) => (load = resolve));
				return debugTrace();
			},
		});
		const tracing = ask(node, 'debug_traceCall', {to: READS});
		out.loading = {block: await ask(node, 'eth_blockNumber')};
		load();
		out.loading.traced = (await tracing).failed;
		await node.dispose();
	}

	// ---- a call: the next block, a past one, and what an estimate fails with ----
	{
		const node = await withCode(await make({miningConfig: {type: 'manual'}}));
		await ask(node, 'evm_setStorageAt', COUNTS, slot(0), slot(5));
		await send(node, 0, COUNTS);
		await node.mine();
		await send(node, 1, COUNTS);
		const returned = (tag: unknown, config = {}) =>
			ask(node, 'debug_traceCall', {to: COUNTS}, tag, config).then(
				(t) => t.returnValue,
			);
		const queued = await returned('pending');
		const head = await returned('latest');
		await node.mine();
		const failure = await ask(
			node,
			'debug_traceCall',
			{from: sender.address, to: FAILS},
			'pending',
			{tracer: 'callTracer'},
		);
		out.calls = {
			queued,
			head,
			past: await returned('0x1'),
			overridden: await returned('latest', {
				stateOverrides: {[COUNTS]: {stateDiff: {[slot(0)]: slot(40)}}},
			}),
			failure,
			estimate: await said(
				ask(node, 'eth_estimateGas', {from: sender.address, to: FAILS}),
			),
			// GASPRICE, returned: the base fee is 1 gwei, and there is no priority fee
			price: await ask(
				node,
				'debug_traceCall',
				{from: sender.address, to: RECURSES, maxFeePerGas: '0x77359400'},
				'latest',
				{stateOverrides: {[RECURSES]: {code: '0x3a5f5260205ff3'}}},
			).then((t) => t.returnValue),
			empty: Object.keys(
				await ask(node, 'debug_traceCall', {to: at('e0')}, 'latest', {
					tracer: 'prestateTracer',
					tracerConfig: {includeEmpty: true},
				}),
			).includes(at('e0')),
			head2: await ask(node, 'eth_getStorageAt', COUNTS, '0x0', 'latest'),
		};
		await node.dispose();
	}

	// ---- a contract that sends, without a signature of its own ----
	{
		const node = await withCode(await make({senderMode: 'trusted'}));
		await ask(node, 'evm_setBalance', RECURSES, '0xde0b6b3a7640000');
		const send = async (nonce: number, to: Hex) =>
			ask(
				node,
				'evm_sendRawTransactionAs',
				await sign(nonce, to, {gas: 100_000n + BigInt(nonce)}),
				RECURSES,
			);
		await send(0, COUNTS);
		const hash = await send(1, COUNTS);
		const {from, output} = await trace(node, hash, {tracer: 'callTracer'});
		out.impersonated = {from, output};
		await node.dispose();
	}

	// ---- one hash twice in a block, from two senders: no trace after it can be trusted ----
	{
		const node = await withCode(
			await make({senderMode: 'trusted', miningConfig: {type: 'manual'}}),
		);
		const raw = await sign(0, READS);
		const as = (from: Hex, bytes: Hex) =>
			ask(node, 'evm_sendRawTransactionAs', bytes, from);
		const twice: Hex = await as(sender.address, raw);
		const between: Hex = await as(sender.address, await sign(1, COUNTS));
		await as(other.address, raw);
		await node.mine();
		out.twice = [
			await said(trace(node, between)),
			await said(trace(node, twice)),
		];
		await node.dispose();
	}

	// ---- what could break it: too deep, too heavy, too long. The node goes on ----
	{
		const node = await withCode(await make({blockGasLimit: 200_000_000n}));
		const call = (to: Hex, config: unknown, more: object = {}) =>
			ask(
				node,
				'debug_traceCall',
				{to, gas: '0x5f5e100', ...more},
				'latest',
				config,
			);
		const deep = await call(RECURSES, {tracer: 'webevmOutlineTracer'}).then(
			(t) => `${t.frames.length} frames`,
			(e) => e.message as string,
		);
		const heavy = await said(call(HEAVY, {tracer: 'callTracer'}));
		const million = {data: slot(100_000)};
		const time = async (config: unknown) => {
			const start = performance.now();
			const result = await call(LOOPS, config, million);
			return {ms: Math.round(performance.now() - start), result};
		};
		const outline = await time({tracer: 'webevmOutlineTracer'});
		const window = await time({
			offset: 700_000,
			limit: 100,
			enableMemory: true,
		});
		out.large = {
			deep,
			heavy,
			heavyPrestate: await said(call(HEAVY, {tracer: 'prestateTracer'})),
			heavyLogs: await followAdvice((c) => call(HEAVY, c), {
				tracer: 'callTracer',
				tracerConfig: {onlyTopCall: true, withLog: true},
			}),
			heavyAdvised: await followAdvice((c) => call(HEAVY, c), {
				tracer: 'callTracer',
				tracerConfig: {withLog: true},
			}),
			steps: outline.result.steps,
			outlineMs: outline.ms,
			windowMs: window.ms,
			window: window.result.structLogs.length,
			whole: await said(
				call(LOOPS, {enableMemory: true}, {data: slot(300_000)}),
			),
			after: await readBy(node, await send(node, 0, READS)),
		};
		await node.dispose();
	}
	return out;
}
