/**
 * entries.ts: what the node reports about the requests it serves, as data (for a hook)
 * and as text (for the terminal).
 */
import type {RpcFailure} from './server.js';

type Hex = `0x${string}`;

export interface EventLog {
	address: Hex;
	topics: Hex[];
	data: Hex;
}

/** The call a client asked for, as it gave it. */
export interface CallRequest {
	from?: Hex;
	to?: Hex | null;
	data?: Hex;
	input?: Hex;
	value?: Hex;
	gas?: Hex;
}

/** A transaction that was mined. */
export interface TransactionEntry {
	kind: 'transaction';
	hash: Hex;
	blockNumber: number;
	from: Hex;
	/** `null` for a creation. */
	to: Hex | null;
	/** The contract it created, whether or not the creation succeeded. */
	contractAddress: Hex | null;
	input: Hex;
	value: bigint;
	gas: bigint;
	gasUsed: bigint;
	reverted: boolean;
	/**
	 * What it reverted with, found by running it again on the block that mined it.
	 * Absent when it succeeded, or when it did not revert the second time (another
	 * transaction of the block changed what it depends on).
	 */
	revertData?: Hex;
	logs: EventLog[];
	/** What it wrote with Solidity's `console.log`. */
	consoleLogs: string[];
}

/** A read that failed or wrote to `console.log`. Others are not reported. */
export interface CallEntry {
	kind: 'call';
	method: string;
	call: CallRequest;
	/** Its `data` is the revert data, when the call reverted. */
	error?: RpcFailure;
	consoleLogs: string[];
}

/** A transaction the node did not take. */
export interface RefusedEntry {
	kind: 'refused';
	method: string;
	/** Absent when it came signed. */
	call?: CallRequest;
	error: RpcFailure;
}

/** A method the node does not have, reported the first time it is asked. */
export interface UnsupportedEntry {
	kind: 'unsupported';
	method: string;
}

export type LogEntry =
	| TransactionEntry
	| CallEntry
	| RefusedEntry
	| UnsupportedEntry;

function ether(wei: bigint): string {
	const digits = wei.toString().padStart(19, '0');
	const fraction = digits.slice(-18).replace(/0+$/, '');
	return `${digits.slice(0, -18)}${fraction ? `.${fraction}` : ''} ETH`;
}

/** The function a call names, as far as the node can tell without an ABI. */
function selectorOf(input: string | undefined): string {
	return input !== undefined && input.length >= 10
		? ` (function ${input.slice(0, 10)})`
		: '';
}

function describeCall(call: CallRequest): string {
	const input = call.input ?? call.data;
	return call.to ? `to ${call.to}${selectorOf(input)}` : 'creating a contract';
}

function revertLine({revertData, gas, gasUsed}: TransactionEntry): string {
	if (revertData === undefined)
		return 'reverted, but not when run again: it depended on state that changed, or on its gas';
	if (revertData !== '0x') return `reverted with ${revertData}`;
	// A call gets at most 63/64 of the gas, so one that ran out of it leaves its caller 1/64.
	return gasUsed * 64n >= gas * 63n
		? 'reverted with no data, having used nearly all its gas: probably out of gas'
		: 'reverted with no data';
}

const consoleLines = (logs: string[]) =>
	logs.flatMap((log) =>
		log
			.split('\n')
			.map((line, i) => (i === 0 ? `console.log: ${line}` : `  ${line}`)),
	);

function failureLines(error: RpcFailure): string[] {
	return typeof error.data === 'string' && error.data !== '0x'
		? [`${error.message}`, `data: ${error.data}`]
		: [error.message];
}

/** An entry as text: a title, then its details. */
export function formatEntry(entry: LogEntry): {title: string; lines: string[]} {
	switch (entry.kind) {
		case 'transaction': {
			const lines = [`from ${entry.from}`];
			if (entry.to) lines.push(`to ${entry.to}${selectorOf(entry.input)}`);
			else if (entry.reverted) lines.push('creating a contract');
			else lines.push(`created ${entry.contractAddress}`);
			if (entry.value > 0n) lines.push(`value ${ether(entry.value)}`);
			lines.push(`gas used ${entry.gasUsed} of ${entry.gas}`);
			if (entry.reverted) lines.push(revertLine(entry));
			lines.push(...consoleLines(entry.consoleLogs));
			return {
				title: `${entry.reverted ? 'FAILED transaction' : 'transaction'} ${entry.hash} in block ${entry.blockNumber}`,
				lines,
			};
		}
		case 'call':
			return {
				title: `${entry.error ? 'FAILED ' : ''}${entry.method} ${describeCall(entry.call)}`,
				lines: [
					...(entry.error ? failureLines(entry.error) : []),
					...consoleLines(entry.consoleLogs),
				],
			};
		case 'refused':
			return {
				title: `REFUSED ${entry.method}${entry.call ? ` ${describeCall(entry.call)}` : ''}`,
				lines: failureLines(entry.error),
			};
		case 'unsupported':
			return {
				title: `method ${entry.method} is not supported (reported once)`,
				lines: [],
			};
	}
}
