/**
 * entries.ts: what the node reports about the requests it serves, as data (for a hook)
 * and as text (for the terminal).
 */
import type {ContractDecoder} from '@rocketh/core';
import type {FailureTrace} from 'webevm/trace-failures';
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
	/** What ran, when the second run failed as the first: it used the same gas. Not enumerable. */
	trace?: FailureTrace;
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
	/** What ran, when it failed while running. The client is not given it. Not enumerable. */
	trace?: FailureTrace;
	consoleLogs: string[];
}

/** A transaction the node did not take. */
export interface RefusedEntry {
	kind: 'refused';
	method: string;
	/** Absent when it came signed. */
	call?: CallRequest;
	error: RpcFailure;
	/** What ran, when it failed while its gas was estimated. The client is not given it. Not enumerable. */
	trace?: FailureTrace;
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

/** Why and where an entry failed, as far as it is known. */
export interface Explanation {
	/** Only for a failure that came with no data. */
	reason?: string;
	/** The calls it went through, innermost first, with their Solidity lines when a hook gives a build. */
	places: readonly string[];
}

function ether(wei: bigint): string {
	const digits = wei.toString().padStart(19, '0');
	const fraction = digits.slice(-18).replace(/0+$/, '');
	return `${digits.slice(0, -18)}${fraction ? `.${fraction}` : ''} ETH`;
}

/** A contract and what is called on it: `Registry.setMessage("hello")`, or what is known of it. */
function describeTarget(
	to: Hex,
	input: Hex | undefined,
	decoder: ContractDecoder | undefined,
): string {
	const call = input && decoder?.call(to, input);
	if (call) return call;
	const name = decoder?.nameOf(to);
	const selector =
		typeof input === 'string' && input.length >= 10
			? ` (function ${input.slice(0, 10)})`
			: '';
	return `to ${name ? `${name} (${to})` : to}${selector}`;
}

const describeCall = (call: CallRequest, decoder?: ContractDecoder) =>
	call.to
		? // what a client sent: it may not be an address at all
			describeTarget(
				call.to,
				call.input ?? call.data,
				typeof call.to === 'string' ? decoder : undefined,
			)
		: 'creating a contract';

function revertLine(
	{revertData, gas, gasUsed, to}: TransactionEntry,
	decoder: ContractDecoder | undefined,
	reason: string | undefined,
): string {
	if (revertData === undefined)
		return 'reverted, but not when run again: it depended on state that changed, or on its gas';
	if (revertData !== '0x')
		return `reverted with ${decoder?.revert(revertData, to) ?? revertData}`;
	if (reason) return `reverted with no data: ${reason}`;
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

function failureLines(
	error: RpcFailure,
	to: Hex | null | undefined,
	decoder: ContractDecoder | undefined,
	explained: Explanation | undefined,
): string[] {
	const places = explained?.places ?? [];
	const reason =
		typeof error.data === 'string' &&
		decoder?.revert(error.data as Hex, typeof to === 'string' ? to : null);
	if (reason) return [`reverted with ${reason}`, ...places];
	return typeof error.data === 'string' && error.data !== '0x'
		? [`${error.message}`, `data: ${error.data}`, ...places]
		: [
				error.message,
				...(explained?.reason ? [`reason: ${explained.reason}`] : []),
				...places,
			];
}

/** An entry as text: a title, then its details. `decoder` names what it knows, `explained` says why it failed. */
export function formatEntry(
	entry: LogEntry,
	decoder?: ContractDecoder,
	explained?: Explanation,
): {title: string; lines: string[]} {
	switch (entry.kind) {
		case 'transaction': {
			const lines = [`from ${entry.from}`];
			if (entry.to) lines.push(describeTarget(entry.to, entry.input, decoder));
			else if (entry.reverted) lines.push('creating a contract');
			else {
				const name =
					entry.contractAddress && decoder?.nameOf(entry.contractAddress);
				lines.push(
					`created ${name ? `${name} (${entry.contractAddress})` : entry.contractAddress}`,
				);
			}
			if (entry.value > 0n) lines.push(`value ${ether(entry.value)}`);
			lines.push(`gas used ${entry.gasUsed} of ${entry.gas}`);
			if (entry.reverted)
				lines.push(
					revertLine(entry, decoder, explained?.reason),
					...(explained?.places ?? []),
				);
			for (const log of entry.logs) {
				const event = decoder?.event(log);
				if (event) lines.push(event);
			}
			lines.push(...consoleLines(entry.consoleLogs));
			return {
				title: `${entry.reverted ? 'FAILED transaction' : 'transaction'} ${entry.hash} in block ${entry.blockNumber}`,
				lines,
			};
		}
		case 'call':
			return {
				title: `${entry.error ? 'FAILED ' : ''}${entry.method} ${describeCall(entry.call, decoder)}`,
				lines: [
					...(entry.error
						? failureLines(entry.error, entry.call.to, decoder, explained)
						: []),
					...consoleLines(entry.consoleLogs),
				],
			};
		case 'refused':
			return {
				title: `REFUSED ${entry.method}${entry.call ? ` ${describeCall(entry.call, decoder)}` : ''}`,
				lines: failureLines(entry.error, entry.call?.to, decoder, explained),
			};
		case 'unsupported':
			return {
				title: `method ${entry.method} is not supported (reported once)`,
				lines: [],
			};
	}
}
