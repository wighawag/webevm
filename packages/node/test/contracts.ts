/** Small hand-assembled contracts, so that the tests need no compiler. */

const byte = (n: number) => n.toString(16).padStart(2, '0');

/** Creation code that deploys `runtime`: CODECOPY(0, 11, len), RETURN(0, len). */
function deploying(runtime: string): `0x${string}` {
	const length = byte(runtime.length / 2);
	return `0x60${length}80600a5f395ff3fe${runtime}`;
}

/** Reverts with 0xdeadbeef: MSTORE(0, 0xdeadbeef), REVERT(28, 4). */
const REVERT = '63deadbeef5f526004601cfd';
export const reverting = deploying(REVERT);

/** Reverts with no data. */
export const revertingWithNothing = deploying('5f5ffd');

/** Never ends, so it runs out of gas: JUMPDEST, PUSH0, JUMP. */
export const endless = deploying('5b5f56');

/** `console.log(string)` of "hi", as Solidity encodes it. */
const LOG_HI =
	'41304fac' +
	byte(32).padStart(64, '0') +
	byte(2).padStart(64, '0') +
	'6869'.padEnd(64, '0');

/** STATICCALL to the console address, then `after`, with the call's input at the end. */
function logging(after: string): `0x${string}` {
	const head = (offset: number) =>
		`6064` +
		`60${byte(offset)}` +
		`5f39` +
		`5f5f60645f` +
		`73000000000000000000636f6e736f6c652e6c6f67` +
		`5afa50` +
		after;
	const offset = head(0).length / 2;
	return deploying(head(offset) + LOG_HI);
}
export const loggingHi = logging('00');
export const loggingHiThenReverting = logging(REVERT);
