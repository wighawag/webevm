/**
 * THE POINT EVALUATION PRECOMPILE (0x0a, EIP-4844) of the default engine.
 *
 * `@ethereumjs/evm` has it, but for the proof itself it asks its caller for a KZG library,
 * and throws without one. A whole library brings the trusted setup, some hundred kilobytes,
 * which is for MAKING proofs. Checking one takes a single point of it and a pairing, and
 * the pairing is in the bundle already, for the BLS precompiles of Prague (EIP-2537). So the
 * check is written here on `NobleBLS`, and everything else is still upstream's: the gas, the
 * length, the versioned hash and the answer.
 *
 * The library is given to this precompile alone, not to the node's `Common`: there it would
 * also let blob transactions in, which this node does not support.
 */
import {createAddressFromString} from '@ethereumjs/util';
import {
	getActivePrecompiles,
	NobleBLS,
	type CustomPrecompile,
	type PrecompileInput,
} from '@ethereumjs/evm';
import type {Common} from '@ethereumjs/common';

const ADDRESS = `0x${'0a'.padStart(40, '0')}` as const;
/** The field of the curve's coordinates, and the order of its groups. */
const P =
	0x1a0111ea397fe69a4b1ba7b6434bacd764774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaabn;
const R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n;

/** What upstream looks for, to call the input invalid. */
const BAD_INPUT = 'C_KZG_BADARGS';

const word = (n: bigint, bytes: number) =>
	n.toString(16).padStart(bytes * 2, '0');
const toBytes = (hex: string) =>
	Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));

/** Points as the BLS precompiles take them: each coordinate in 64 bytes. */
const g1 = (x: bigint, y: bigint) => word(x, 64) + word(y, 64);
/** x and y in the order of the precompiles, the real part first. */
const g2 = (...coordinates: bigint[]) =>
	coordinates.map((n) => word(n, 64)).join('');
const G1 = g1(
	0x17f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bbn,
	0x08b3f481e3aaa0f1a09e30ed741d8ae4fcf5e095d5d00af600db18cb2c04b3edd03cc744a2888ae40caa232946c5e7e1n,
);
const G2 = g2(
	0x024aa2b2f08f0a91260805272dc51051c6e47ad4fa403b02b4510b647ae3d1770bac0326a805bbefd48056c8c121bdb8n,
	0x13e02b6052719f607dacd3a088274f65596bd0d09920b61ab5da61bbdc7f5049334cf11213945d57e5ac7d055d042b7en,
	0x0ce5d527727d6e118cc9cdc6da2e351aadfd9baa8cbdd3a76d429a695160d12c923ac9cc3baca289e193548608b82801n,
	0x0606c4a02ea734cc32acd2b02bc28b99cb3e287e85a763af267492ab572e99ab3f370d275cec1da1aaa9075ff05f79ben,
);
/** The ceremony's secret times G2: `g2_monomial[1]` of its published setup. */
const TAU_G2 = g2(
	0x185cbfee53492714734429b7b38608e23926c911cceceac9a36851477ba4c60b087041de621000edc98edada20c1def2n,
	0x15bfd7dd8cdeb128843bc287230af38926187075cbfbefa81009a2ce615ac53d2914e5870cb452d2afaaab24f3499f72n,
	0x014353bdb96b626dd7d5ee8599d1fca2131569490e28de18e82451a496a9c9794ce26d105941f383ee689bfbbb832a99n,
	0x1666c54b0a32529503432fcae0181b4bef79de09fc63671fda5ed1ba9bfa07899495346f3d7ac9cd23048ef30d0a154fn,
);

function power(base: bigint, exponent: bigint): bigint {
	let result = 1n;
	for (; exponent > 0n; exponent >>= 1n) {
		if (exponent & 1n) result = (result * base) % P;
		base = (base * base) % P;
	}
	return result;
}

/** A point of 48 bytes (`0x` hex): three flags, then x. Throws when it is none. */
function decompress(compressed: string): string {
	const bits = BigInt(compressed);
	const flags = bits >> 381n;
	const x = bits & ((1n << 381n) - 1n);
	const isInfinity = (flags & 2n) !== 0n;
	if ((flags & 4n) === 0n || x >= P || (isInfinity && (flags !== 6n || x)))
		throw new Error(BAD_INPUT);
	if (isInfinity) return g1(0n, 0n);
	const square = (x ** 3n + 4n) % P;
	const y = power(square, (P + 1n) / 4n);
	if ((y * y) % P !== square) throw new Error(BAD_INPUT);
	return g1(x, y > P / 2n === ((flags & 1n) !== 0n) ? y : P - y);
}

/** Whether the polynomial committed to is `y` at `z`. Throws on what is no field element or point. */
function verifyProof(
	bls: NobleBLS,
	commitment: string,
	z: string,
	y: string,
	proof: string,
): boolean {
	const at = BigInt(z);
	const value = BigInt(y);
	if (at >= R || value >= R) throw new Error(BAD_INPUT);
	const [c, p] = [decompress(commitment), decompress(proof)];
	const sum = (...terms: [string, bigint][]) =>
		Array.from(
			// It refuses a point outside of the group.
			bls.msmG1(toBytes(terms.map(([q, n]) => q + word(n, 32)).join(''))),
			(byte) => byte.toString(16).padStart(2, '0'),
		).join('');
	// e(C - y G1 + z proof, G2) = e(proof, tau G2)
	const left = sum([c, 1n], [G1, (R - value) % R], [p, at]);
	const right = sum([p, R - 1n]);
	const [last] = bls
		.pairingCheck(toBytes(left + G2 + right + TAU_G2))
		.slice(-1);
	return last === 1;
}

/** The precompile, for `customPrecompiles`. */
export function pointEvaluation(common: Common): CustomPrecompile {
	const upstream = getActivePrecompiles(common).get(ADDRESS.slice(2))!;
	const bls = new NobleBLS();
	const kzg = {
		verifyProof: (c: string, z: string, y: string, proof: string) =>
			verifyProof(bls, c, z, y, proof),
	};
	const withKzg: Common = Object.create(common, {
		customCrypto: {value: {...common.customCrypto, kzg}},
	});
	return {
		address: createAddressFromString(ADDRESS),
		function: (input: PrecompileInput) => upstream({...input, common: withKzg}),
	};
}
