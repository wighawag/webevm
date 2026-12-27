/**
 * trace-digest.ts: a trace, reduced to what geth and webevm must agree on, and to a
 * number for each part of it. ../fixtures/geth-traces.json holds geth's. Used by the
 * tests and by docs/spikes/debug-traces-against-geth, which makes that file.
 *
 * Left out: the TEXT of errors, which the specification leaves to each client, and the
 * balances of the senders and of the fee recipient, which depend on the block's fees.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const ZERO_HASH = `0x${'0'.repeat(64)}`;

function canonical(value: any): any {
	if (Array.isArray(value)) return value.map(canonical);
	if (value === null || typeof value !== 'object') return value;
	return Object.fromEntries(
		Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort()
			.map((key) => [key, canonical(value[key])]),
	);
}

/** cyrb53: 53 bits, for text that nobody chose to collide. */
function hashOf(value: any): number {
	const text = JSON.stringify(canonical(value));
	let a = 0xdeadbeef;
	let b = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		a = Math.imul(a ^ c, 2654435761);
		b = Math.imul(b ^ c, 1597334677);
	}
	a =
		Math.imul(a ^ (a >>> 16), 2246822507) ^
		Math.imul(b ^ (b >>> 13), 3266489909);
	b =
		Math.imul(b ^ (b >>> 16), 2246822507) ^
		Math.imul(a ^ (a >>> 13), 3266489909);
	return 4294967296 * (2097151 & b) + (a >>> 0);
}

const withoutErrorText = (value: any): any =>
	Array.isArray(value)
		? value.map(withoutErrorText)
		: value !== null && typeof value === 'object'
			? Object.fromEntries(
					Object.entries(value).map(([key, v]) => [
						key,
						key === 'error' ? true : withoutErrorText(v),
					]),
				)
			: value;

/** `masked`: the accounts whose balance depends on fees. `coinbase` is another on each node. */
function withoutFees(state: any, masked: Set<string>, coinbase: string): any {
	return Object.fromEntries(
		Object.entries<any>(state)
			.filter(
				([address, account]) =>
					address !== coinbase &&
					// geth's account that was not there before and is not after
					!(
						account.codeHash === ZERO_HASH && Object.keys(account).length === 1
					),
			)
			.map(([address, account]) => [
				address,
				masked.has(address) && account.balance !== undefined
					? {...account, balance: '*'}
					: account,
			]),
	);
}

export const TRACE_CONFIGS = {
	steps: {enableMemory: true, enableReturnData: true},
	calls: {tracer: 'callTracer', tracerConfig: {withLog: true}},
	top: {
		tracer: 'callTracer',
		tracerConfig: {onlyTopCall: true, withLog: true},
	},
	pre: {tracer: 'prestateTracer'},
	bare: {
		tracer: 'prestateTracer',
		tracerConfig: {disableCode: true, disableStorage: true},
	},
	diff: {tracer: 'prestateTracer', tracerConfig: {diffMode: true}},
} as const;

export interface TraceDigest {
	steps: {count: number; hash: number};
	calls: number;
	top: number;
	pre: number;
	bare: number;
	diff: number;
}

/** The digest of one transaction's traces, asked for with {@link TRACE_CONFIGS}. */
export function digestOf(
	traces: Record<keyof typeof TRACE_CONFIGS, any>,
	masked: Set<string>,
	coinbase: string,
): TraceDigest {
	const {pre, post} = traces.diff;
	return {
		steps: {
			count: traces.steps.structLogs.length,
			hash: hashOf(withoutErrorText(traces.steps)),
		},
		calls: hashOf(withoutErrorText(traces.calls)),
		top: hashOf(withoutErrorText(traces.top)),
		pre: hashOf(withoutFees(traces.pre, masked, coinbase)),
		bare: hashOf(withoutFees(traces.bare, masked, coinbase)),
		diff: hashOf({
			pre: withoutFees(pre, masked, coinbase),
			post: withoutFees(post, masked, coinbase),
		}),
	};
}
