/**
 * opcodes.ts: the names of the EVM's instructions, for `webevm/debug-trace`. An opcode
 * that is not here is not defined on any fork webevm offers. One that is, but not on the
 * node's fork, is found out by evm2, which refuses to run it.
 */
const from = (first: number, names: string) =>
	names.split(' ').map((name, i) => [first + i, name] as const);
const numbered = (first: number, name: string, start: number, end: number) =>
	Array.from(
		{length: end - start + 1},
		(_, i) => [first + i, `${name}${start + i}`] as const,
	);

export const OPCODES: Readonly<Record<number, string>> =
	/* @__PURE__ */ Object.fromEntries([
		...from(
			0x00,
			'STOP ADD MUL SUB DIV SDIV MOD SMOD ADDMOD MULMOD EXP SIGNEXTEND',
		),
		...from(
			0x10,
			'LT GT SLT SGT EQ ISZERO AND OR XOR NOT BYTE SHL SHR SAR CLZ',
		),
		[0x20, 'KECCAK256'],
		...from(
			0x30,
			'ADDRESS BALANCE ORIGIN CALLER CALLVALUE CALLDATALOAD CALLDATASIZE CALLDATACOPY CODESIZE CODECOPY GASPRICE EXTCODESIZE EXTCODECOPY RETURNDATASIZE RETURNDATACOPY EXTCODEHASH',
		),
		...from(
			0x40,
			'BLOCKHASH COINBASE TIMESTAMP NUMBER PREVRANDAO GASLIMIT CHAINID SELFBALANCE BASEFEE BLOBHASH BLOBBASEFEE',
		),
		...from(
			0x50,
			'POP MLOAD MSTORE MSTORE8 SLOAD SSTORE JUMP JUMPI PC MSIZE GAS JUMPDEST TLOAD TSTORE MCOPY PUSH0',
		),
		...numbered(0x60, 'PUSH', 1, 32),
		...numbered(0x80, 'DUP', 1, 16),
		...numbered(0x90, 'SWAP', 1, 16),
		...numbered(0xa0, 'LOG', 0, 4),
		...from(0xf0, 'CREATE CALL CALLCODE RETURN DELEGATECALL CREATE2'),
		[0xfa, 'STATICCALL'],
		[0xfd, 'REVERT'],
		[0xfe, 'INVALID'],
		[0xff, 'SELFDESTRUCT'],
	]);
