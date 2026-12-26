/**
 * observe.ts: turns what goes through a node into log entries.
 */
import type {SlimNode} from 'webevm';
import type {FailureTrace} from 'webevm/trace-failures';
import type {
	CallRequest,
	EventLog,
	LogEntry,
	TransactionEntry,
} from './entries.js';
import {failureOf, type RequestFunction, type RpcRequest} from './server.js';

type Hex = `0x${string}`;

const SENDS = new Set([
	'eth_sendTransaction',
	'eth_sendRawTransaction',
	'eth_sendRawTransactionSync',
	'evm_sendRawTransactionAs',
	'evm_sendRawTransactionSyncAs',
]);
const READS = new Set(['eth_call', 'eth_estimateGas', 'eth_fillTransaction']);

const METHOD_NOT_FOUND = -32601;

interface RpcTransaction {
	hash: Hex;
	from: Hex;
	to: Hex | null;
	input: Hex;
	value: Hex;
	gas: Hex;
	accessList?: {address: Hex; storageKeys: Hex[]}[];
	authorizationList?: unknown[];
}

interface RpcReceipt {
	status: Hex;
	gasUsed: Hex;
	contractAddress: Hex | null;
	logs: EventLog[];
}

/** What webevm put on the error of a call that failed while running. */
const traceOf = (thrown: unknown) =>
	(thrown as {trace?: FailureTrace} | null | undefined)?.trace;

/** Not enumerable: it is long, and has `bigint`s, so a hook that prints or serializes an entry goes on. */
function withTrace<T extends object>(
	entry: T,
	trace: FailureTrace | undefined,
): T & {trace?: FailureTrace} {
	return trace ? Object.defineProperty(entry, 'trace', {value: trace}) : entry;
}

/** What ends a call and leaves it the gas it had not used. Anything else takes all it was given. */
const LEAVES_GAS = ['revert', 'insufficient-balance', 'call-too-deep'];

/**
 * Whether a second run ran as the mined transaction did, which used `gasUsed`. The gas tells,
 * and only when nothing in it ran out: what does uses all it was given wherever that was, and
 * a second run does not cost quite the same (what an access list makes cheaper, the state other
 * transactions of the block left, the price of gas). Nor does it tell when the transaction was
 * charged the least for its data, and not for what it ran.
 */
const ranAsMined = (trace: FailureTrace, gasUsed: bigint): boolean =>
	trace.gasUsed === gasUsed &&
	trace.framesDropped === 0 &&
	trace.frames[0].gasUsed + trace.intrinsicGas === gasUsed &&
	trace.frames.every(
		({failure}) => failure === undefined || LEAVES_GAS.includes(failure),
	);

export interface Observed {
	/** The node's `request`, reported to `onEntry`. */
	request: RequestFunction;
	/** The node's `request`, for the node's own questions: nothing is reported. */
	quietRequest: RequestFunction;
	/** Once every entry so far has been handed over. */
	settled(): Promise<void>;
	stop(): void;
}

/**
 * Report what `node` does to `onEntry`, one entry at a time. The node must have been
 * created with `consoleLog`. `answer` is its `request`, or one in front of it.
 */
export function observe(
	node: Pick<SlimNode, 'onNewHead' | 'onConsoleLog'>,
	answer: RequestFunction,
	onEntry: (entry: LogEntry, madeAt: number) => Promise<void>,
): Observed {
	let reported: Promise<void> = Promise.resolve();
	/** Entries are handed over in the order of these calls. */
	function report(entries: () => Promise<LogEntry[]>) {
		const madeAt = Date.now();
		reported = reported
			.then(async () => {
				for (const entry of await entries()) await onEntry(entry, madeAt);
			})
			.catch((error) => console.error('webevm-node: the log failed:', error));
	}

	const byTransaction = new Map<string, string[]>();
	let ofCurrentCall: string[] = [];
	const stopConsole = node.onConsoleLog((entry) => {
		if (entry.source !== 'transaction') {
			ofCurrentCall.push(entry.message);
			return;
		}
		const logs = byTransaction.get(entry.txHash) ?? [];
		logs.push(entry.message);
		byTransaction.set(entry.txHash, logs);
	});

	let lastCall: Promise<unknown> = Promise.resolve();
	/**
	 * An `eth_call` and what it wrote to `console.log`. A line does not say which call
	 * wrote it, so they go one at a time (the node runs them one at a time anyway).
	 */
	function callAlone(
		request: RpcRequest,
	): Promise<{result?: unknown; thrown?: {error: unknown}; logs: string[]}> {
		const run = lastCall.then(async () => {
			ofCurrentCall = [];
			try {
				return {result: await answer(request), logs: ofCurrentCall};
			} catch (error) {
				return {thrown: {error}, logs: ofCurrentCall};
			}
		});
		lastCall = run;
		return run;
	}
	/** Any other request, after the calls that came before it, as the node would run it. */
	const inTurn: RequestFunction = (request) =>
		lastCall.then(() => answer(request));

	const quietRequest: RequestFunction = async (request) => {
		if (request.method !== 'eth_call') return inTurn(request);
		const {result, thrown} = await callAlone(request);
		if (thrown) throw thrown.error;
		return result;
	};

	/**
	 * What a mined transaction reverted with: see {@link TransactionEntry.revertData}. Nothing in it
	 * when it does not fail, and `undefined` when it is not the contract that failed.
	 */
	async function runAgain(
		tx: RpcTransaction,
		blockHash: Hex,
		gas: Hex,
	): Promise<Pick<TransactionEntry, 'revertData' | 'trace'> | undefined> {
		const {from, to, input, value, accessList, authorizationList} = tx;
		try {
			await quietRequest({
				method: 'eth_call',
				params: [
					{
						from,
						...(to ? {to} : {}),
						data: input,
						value,
						gas,
						...(accessList?.length ? {accessList} : {}),
						...(authorizationList?.length ? {authorizationList} : {}),
					},
					{blockHash},
				],
			});
			return {};
		} catch (error) {
			const {code, data} = failureOf(error);
			// 3 is the code of a revert: any other failure says nothing about this one.
			return code === 3 && typeof data === 'string'
				? {revertData: data as Hex, trace: traceOf(error)}
				: undefined;
		}
	}

	/** The same, with what ran if that run is the same failure. */
	async function failureOfMined(
		tx: RpcTransaction,
		blockHash: Hex,
		gasUsed: Hex,
	): Promise<Pick<TransactionEntry, 'revertData' | 'trace'>> {
		const isSame = ({trace}: {trace?: FailureTrace}) =>
			trace !== undefined && ranAsMined(trace, BigInt(gasUsed));
		let last = (await runAgain(tx, blockHash, tx.gas)) ?? {};
		// A call has all of its gas to run with, a transaction what its data leaves. With more
		// it may fail for another reason, which comes later, and happen to use as much.
		const left = BigInt(tx.gas) - (last.trace?.intrinsicGas ?? 0n);
		if (last.trace && left > 0n) {
			const exact = await runAgain(tx, blockHash, `0x${left.toString(16)}`);
			if (exact && isSame(exact)) return exact;
			// It ran out of gas the transaction had left, which paid less for what its access
			// list names. Without a call that could have run out by itself, nor a refund for an
			// authorization, the transaction did not run out at all, so it failed as the first
			// run did.
			const ranOut =
				exact?.trace?.gasUsed === BigInt(tx.gas) &&
				BigInt(gasUsed) < BigInt(tx.gas);
			const isAlone =
				last.trace.frames.length === 1 &&
				last.trace.framesDropped === 0 &&
				!tx.authorizationList?.length;
			// The second run does not get what the lists make cheaper: with the gas the transaction had it can
			// fail for want of it, and with more go further. Where they differ, neither tells.
			const hasLists = tx.accessList?.length || tx.authorizationList?.length;
			if (!exact || (ranOut && isAlone)) {
				if (isSame(last)) return last;
			} else
				last = hasLists && exact.revertData !== last.revertData ? {} : exact;
		}
		// It used all its gas and the second run did not: what that one failed with is not why.
		if (
			BigInt(gasUsed) === BigInt(tx.gas) &&
			last.trace?.gasUsed !== BigInt(gasUsed)
		)
			return {revertData: '0x'};
		return last.revertData === undefined ? {} : {revertData: last.revertData};
	}

	async function transactionEntry(
		tx: RpcTransaction,
		block: {number: Hex; hash: Hex},
		consoleLogs: string[],
	): Promise<TransactionEntry | undefined> {
		const receipt = (await answer({
			method: 'eth_getTransactionReceipt',
			params: [tx.hash],
		})) as RpcReceipt | null;
		if (!receipt) return undefined;
		const reverted = receipt.status !== '0x1';
		const {revertData, trace} = reverted
			? await failureOfMined(tx, block.hash, receipt.gasUsed)
			: {};
		const entry: TransactionEntry = {
			kind: 'transaction',
			hash: tx.hash,
			blockNumber: Number(block.number),
			from: tx.from,
			to: tx.to,
			contractAddress: receipt.contractAddress,
			input: tx.input,
			value: BigInt(tx.value),
			gas: BigInt(tx.gas),
			gasUsed: BigInt(receipt.gasUsed),
			reverted,
			...(revertData === undefined ? {} : {revertData}),
			logs: receipt.logs.map(({address, topics, data}) => ({
				address,
				topics,
				data,
			})),
			consoleLogs,
		};
		return withTrace(entry, trace);
	}

	async function blockEntries(
		hash: string,
		logs: ReadonlyMap<string, string[]>,
	): Promise<LogEntry[]> {
		const block = (await answer({
			method: 'eth_getBlockByHash',
			params: [hash, true],
		})) as {number: Hex; hash: Hex; transactions: RpcTransaction[]} | null;
		const entries = await Promise.all(
			(block?.transactions ?? []).map((tx) =>
				transactionEntry(tx, block!, logs.get(tx.hash) ?? []),
			),
		);
		return entries.filter((entry) => entry !== undefined);
	}

	const stopHeads = node.onNewHead(({hash}) => {
		// All of it is asked now and not when its turn to be reported comes: by then an
		// `evm_revert` may have taken the block away. The console lines of a block are
		// delivered just before its head, so what is here is this block's.
		const logs = new Map(byTransaction);
		byTransaction.clear();
		const entries = blockEntries(hash, logs);
		entries.catch(() => {}); // reported by the one that awaits it
		report(() => entries);
	});

	const unsupported = new Set<string>();
	const callOf = (params: unknown[] | undefined) =>
		(params?.[0] ?? {}) as CallRequest;

	function reportFailure(
		method: string,
		params: unknown[] | undefined,
		thrown: unknown,
	) {
		const error = failureOf(thrown);
		if (error.code === METHOD_NOT_FOUND) {
			if (unsupported.has(method)) return;
			unsupported.add(method);
			report(async () => [{kind: 'unsupported', method}]);
		} else if (SENDS.has(method)) {
			const call = typeof params?.[0] === 'object' ? callOf(params) : undefined;
			report(async () => [
				withTrace(
					{kind: 'refused', method, ...(call ? {call} : {}), error},
					traceOf(thrown),
				),
			]);
		} else if (READS.has(method)) {
			report(async () => [
				withTrace(
					{kind: 'call', method, call: callOf(params), error, consoleLogs: []},
					traceOf(thrown),
				),
			]);
		}
	}

	return {
		async request(request) {
			const {method, params} = request;
			if (method === 'eth_call') {
				const {result, thrown, logs} = await callAlone(request);
				if (thrown || logs.length > 0)
					report(async () => [
						withTrace(
							{
								kind: 'call',
								method,
								call: callOf(params),
								...(thrown ? {error: failureOf(thrown.error)} : {}),
								consoleLogs: logs,
							},
							traceOf(thrown?.error),
						),
					]);
				if (thrown) throw thrown.error;
				return result;
			}
			try {
				return await inTurn(request);
			} catch (error) {
				reportFailure(method, params, error);
				throw error;
			}
		},
		quietRequest,
		settled: () => reported,
		stop() {
			stopConsole();
			stopHeads();
		},
	};
}
