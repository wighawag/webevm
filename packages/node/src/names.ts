/**
 * names.ts: what the hooks know of the contracts, as a decoder of what the log shows.
 */
import type {ContractDecoder, KnownContract} from '@rocketh/core';
import type {LogEntry} from './entries.js';

type Address = `0x${string}`;

/**
 * How long, from when it was made, an entry about a contract nobody knows waits for one who does. A
 * deploy tool writes a record once it has seen the transaction mined, and rocketh looks every second.
 */
const HOLD_MS = 2000;
const POLL_MS = 50;

const isCall = (input: string | undefined) =>
	input !== undefined && input !== '0x';

/** The contracts an entry is about, which its text names when it can. */
function contractsOf(entry: LogEntry): Address[] {
	switch (entry.kind) {
		case 'transaction':
			return [
				...(entry.to && isCall(entry.input) ? [entry.to] : []),
				...(entry.contractAddress && !entry.reverted
					? [entry.contractAddress]
					: []),
				...entry.logs.map((log) => log.address),
			];
		case 'call':
		case 'refused':
			return typeof entry.call?.to === 'string' &&
				isCall(entry.call.input ?? entry.call.data)
				? [entry.call.to]
				: [];
		case 'unsupported':
			return [];
	}
}

/**
 * The decoder for an entry made at `madeAt`, once `contracts` gives those it is about or its time is
 * up. `contracts` is asked again and again meanwhile, and gives the same array while nothing changed.
 */
export async function decoderFor(
	entry: LogEntry,
	madeAt: number,
	contracts: () => Promise<readonly KnownContract[]>,
	isClosing: () => boolean,
	last: {of?: readonly KnownContract[]; decoder?: ContractDecoder},
): Promise<ContractDecoder> {
	// Loaded with the first entry: it brings viem, and a node starts faster without.
	const {createContractDecoder} = await import('@rocketh/core');
	const wanted = contractsOf(entry);
	for (;;) {
		const known = await contracts();
		if (last.decoder === undefined || last.of !== known) {
			last.decoder = createContractDecoder(known);
			last.of = known;
		}
		const {decoder} = last;
		if (
			isClosing() ||
			Date.now() - madeAt >= HOLD_MS ||
			wanted.every((address) => decoder.nameOf(address) !== undefined)
		)
			return decoder;
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
	}
}
