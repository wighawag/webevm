// Random programs (packages/webevm/test/helpers/random-programs.ts), traced by geth and by webevm as a
// `debug_traceCall` on the same state and block, field by field.
//   GETH=/path/to/geth node random.mjs [first seed] [how many]
import {random, randomProgram} from '../../../packages/webevm/test/helpers/random-programs.ts';
import {makers, stopAll} from './nodes.mjs';
import {accounts} from './scenarios.mjs';

// With a gas price: without one geth runs a call as if the base fee were 0, and webevm with that of the block.
const [first, count] = [Number(process.argv[2] ?? 1), Number(process.argv[3] ?? 500)];
const from = `0x${'99'.repeat(20)}`;
const at = (n) => (0xc000 + n).toString(16).padStart(40, '0');
const withoutText = (value) =>
	JSON.stringify(value, (key, v) => (key === 'error' ? true : v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const different = {};
let steps = 0;
let failed = 0;
try {
	const geth = await makers.geth(accounts);
	const ours = await makers.webevm(accounts);
	const head = await ours.q('eth_getBlockByNumber', 'latest', false);
	const blockOverrides = {number: head.number, time: head.timestamp, feeRecipient: head.miner, prevRandao: head.mixHash, gasLimit: head.gasLimit, baseFeePerGas: head.baseFeePerGas};
	for (let seed = first; seed < first + count; seed++) {
		const next = random(seed);
		const targets = [0, 1, 2, 3].map(at);
		const stateOverrides = {[from]: {balance: '0xde0b6b3a7640000'}};
		for (const t of targets)
			stateOverrides[`0x${t}`] = {
				code: randomProgram(next, [...targets, 'dead'.padStart(40, '0')], 2 + Math.floor(next() * 40)),
				balance: `0x${Math.floor(next() * 20).toString(16)}`,
				stateDiff: {[`0x${'0'.repeat(64)}`]: `0x${'0'.repeat(63)}7`},
			};
		const call = {from, to: `0x${targets[0]}`, data: `0x${'ab'.repeat(Math.floor(next() * 70))}`, value: `0x${Math.floor(next() * 4)}`, gas: `0x${(100_000 + Math.floor(next() ** 2 * 3e6)).toString(16)}`, nonce: '0x0', gasPrice: '0x77359400'};
		for (const config of [{enableMemory: true, enableReturnData: true}, {tracer: 'callTracer', tracerConfig: {withLog: true}}, {tracer: 'prestateTracer'}]) {
			const [a, b] = await Promise.all([
				geth.q('debug_traceCall', call, 'latest', {...config, stateOverrides, blockOverrides}),
				ours.q('debug_traceCall', call, 'latest', {...config, stateOverrides}),
			].map((p) => p.catch((e) => ({ERROR: e.message}))));
			steps += b.structLogs?.length ?? 0;
			if (b.structLogs && b.failed) failed++;
			if (withoutText(a) === withoutText(b)) continue;
			// geth leaves out a slot whose SLOAD or SSTORE ran out of gas
			const isMoreSlots = config.tracer === 'prestateTracer' && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((address) => {
				const [x, y] = [a[address], b[address] ?? {}];
				const slots = Object.fromEntries(Object.entries(y.storage ?? {}).filter(([slot]) => x.storage?.[slot] !== undefined));
				return withoutText({...x, storage: x.storage ?? {}}) === withoutText({...y, storage: slots});
			});
			const kind = `${config.tracer ?? 'steps'}${isMoreSlots ? ', more slots' : ''}`;
			different[kind] = (different[kind] ?? 0) + 1;
			if (different[kind] > 5) continue;
			if (config.tracer === 'prestateTracer') {
				for (const address of new Set([...Object.keys(a), ...Object.keys(b)]))
					if (withoutText(a[address]) !== withoutText(b[address])) console.log(`seed ${seed}, prestate of ${address}\n  geth   ${JSON.stringify({...a[address], code: undefined})}\n  webevm ${JSON.stringify({...b[address], code: undefined})}`);
				continue;
			}
			const i = a.structLogs?.findIndex((s, n) => withoutText(s) !== withoutText(b.structLogs?.[n]));
			console.log(`seed ${seed}, ${config.tracer ?? 'steps'}${i === undefined ? '' : `, step ${i}`}\n  geth   ${JSON.stringify(a.structLogs?.[i] ?? a).slice(0, 700)}\n  webevm ${JSON.stringify(b.structLogs?.[i] ?? b).slice(0, 700)}`);
		}
	}
	console.log({first, count, steps, failed, different});
} finally {
	stopAll();
}
process.exit();
