/**
 * random-programs.ts: contracts nobody would write, from a seed. They keep enough on the
 * stack to get somewhere, call each other and precompiles in every way, create, log,
 * destroy themselves, move memory about, and stop in every way there is.
 */

/** mulberry32: the same numbers for the same seed, everywhere. */
export function random(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Without 0x0a: on webevm's default engine a contract that calls it breaks the node, which
 * was never given the setup that precompile needs.
 */
const PRECOMPILES = [
	1, 2, 3, 4, 5, 6, 7, 8, 9, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x100,
];

const byte = (n: number) => n.toString(16).padStart(2, '0');

/** Runtime code of `length` pieces, that calls among `targets` (20 bytes each, no 0x). */
export function randomProgram(
	next: () => number,
	targets: readonly string[],
	length: number,
): string {
	const upTo = (n: number) => Math.floor(next() * n);
	const pick = <T>(list: readonly T[]) => list[upTo(list.length)];
	const push = (n: number) =>
		n === 0
			? '5f'
			: n < 256
				? `60${byte(n)}`
				: `62${n.toString(16).padStart(6, '0')}`;
	/** Small, most often: offsets, sizes and slots that meet again. */
	const small = () => push(pick([0, 0, 1, 2, 31, 32, 33, 64, 96, upTo(300)]));
	const value = () =>
		pick([
			small,
			small,
			() => `7f${Array.from({length: 32}, () => byte(upTo(256))).join('')}`,
			() => '30',
			() => '5a',
			() => '33',
			() => '47',
		])();
	const gas = () =>
		pick(['5a', '5a', push(upTo(5000)), push(upTo(60_000)), push(2300)]);
	const target = () =>
		next() < 0.8 ? `73${pick(targets)}` : push(pick(PRECOMPILES));
	const range = () => small() + small();
	const pieces: (() => string)[] = [
		// arithmetic and comparison, two in and one out
		() =>
			value() +
			value() +
			byte(
				pick([
					1, 2, 3, 4, 5, 6, 7, 0x0b, 0x10, 0x11, 0x12, 0x13, 0x14, 0x16, 0x17,
					0x18, 0x1a, 0x1b, 0x1c, 0x1d,
				]),
			),
		() => value() + value() + small() + pick(['08', '09']),
		() => small() + value() + '0a', // EXP
		() =>
			value() +
			pick([
				'15',
				'19',
				'1e',
				'35',
				'40',
				'49',
				'51',
				'54',
				'5c',
				'31',
				'3b',
				'3f',
			]),
		() =>
			pick([
				'30',
				'32',
				'33',
				'34',
				'36',
				'38',
				'3a',
				'3d',
				'41',
				'42',
				'43',
				'44',
				'45',
				'46',
				'47',
				'48',
				'4a',
				'58',
				'59',
				'5a',
			]),
		// memory
		() => value() + small() + pick(['52', '53']),
		() => small() + small() + small() + pick(['37', '39', '5e', '5e']),
		() => small() + small() + small() + target() + '3c',
		() => (next() < 0.05 ? range() + small() : '3d5f5f') + '3e',
		() => range() + '20',
		// storage, both kinds
		() => pick([small, value])() + small() + pick(['55', '55', '5d']),
		() => small() + pick(['54', '54', '5c']),
		// the stack
		() =>
			value() +
			value() +
			value() +
			value() +
			pick(['81', '82', '83', '90', '91', '92', '50', '5050']),
		() => (next() < 0.05 ? pick(['50', '80', '90', '8f', '9f']) : value()), // may be too much for what is there
		// a jump over a byte that is not an instruction, taken or not
		() => `${value()}58600801${pick(['57', '57'])}5b5b5b5b5b`,
		// logs
		() => {
			const topics = upTo(5);
			return (
				Array.from({length: topics}, value).join('') +
				range() +
				byte(0xa0 + topics)
			);
		},
		// calls: out size, out, in size, in, (value,) to, gas
		() =>
			range() +
			range() +
			pick([push(0), push(0), push(upTo(9))]) +
			target() +
			gas() +
			pick(['f1', 'f1', 'f2']),
		() => range() + range() + target() + gas() + pick(['f4', 'fa']),
		() => `365f5f37${push(32)}${push(0)}365f${target()}${gas()}f4`,
		// creates: the init code is what memory holds, or a small contract
		() => small() + range() + push(upTo(3)) + 'f5',
		() => range() + push(upTo(3)) + 'f0',
		() =>
			`6960${byte(pick([0xfe, 0x00, 0xef, 0x5b]))}60005360${byte(1 + upTo(3))}6000f3${push(0)}52600a601660${byte(upTo(3))}f0`,
	];
	const good = ['00', `${range()}f3`, '', '3d5f5f3e3d5ff3', `${target()}ff`];
	const bad = [
		`${range()}fd`,
		'fe',
		'0c',
		`${value()}56`,
		`${push(2 ** 23)}${push(0)}fd`,
	];
	const end = () => pick(next() < 0.75 ? good : bad);

	let code = '';
	for (let i = 0; i < length; i++) {
		code += pick(pieces)();
		if (next() < 0.01) code += end();
	}
	return `0x${code}${end()}`;
}
