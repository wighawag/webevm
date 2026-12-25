/**
 * observe.ts: turns what goes through a node into log entries.
 */
import type {SlimNode} from 'webevm';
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
}

interface RpcReceipt {
	status: Hex;
	gasUsed: Hex;
	contractAddress: Hex | null;
	logs: EventLog[];
}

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

	/** What a mined transaction reverted with: see {@link TransactionEntry.revertData}. */
	async function revertDataOf(
		tx: RpcTransaction,
		blockHash: Hex,
	): Promise<Hex | undefined> {
		const {from, to, input, value, gas} = tx;
		try {
			await quietRequest({
				method: 'eth_call',
				params: [
					{from, ...(to ? {to} : {}), data: input, value, gas},
					{blockHash},
				],
			});
			return undefined;
		} catch (error) {
			const {code, data} = failureOf(error);
			// 3 is the code of a revert: any other failure says nothing about this one.
			return code === 3 && typeof data === 'string' ? (data as Hex) : undefined;
		}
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
		const revertData = reverted
			? await revertDataOf(tx, block.hash)
			: undefined;
		return {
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
				{
					kind: 'refused',
					method,
					...(call ? {call} : {}),
					error,
				},
			]);
		} else if (READS.has(method)) {
			report(async () => [
				{
					kind: 'call',
					method,
					call: callOf(params),
					error,
					consoleLogs: [],
				},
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
						{
							kind: 'call',
							method,
							call: callOf(params),
							...(thrown ? {error: failureOf(thrown.error)} : {}),
							consoleLogs: logs,
						},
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
