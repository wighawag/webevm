/**
 * engine-throws.spec.ts: an engine that FAILS in the middle of its work, which is not a
 * revert, leaves the node as it was (ADR 0025). On webevm 0.18 it left a checkpoint open and
 * its writes in the state, and with `stateHistory` no block could be mined any more. The way
 * there was the precompile at 0x0a, which the default engine now has.
 *
 * fixtures/chains-hurt-by-0.18.json: chains hurt like that, as 0.18.0 saved them, made by
 * docs/spikes/the-engine-fails-in-the-middle.
 */
import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';

/* eslint-disable @typescript-eslint/no-explicit-any */
const here = dirname(fileURLToPath(import.meta.url));
const saved = JSON.parse(
	readFileSync(resolve(here, './fixtures/chains-hurt-by-0.18.json'), 'utf8'),
);

for (const engine of ['default', 'revm', 'evm2'])
	test(`a failure of the ${engine} engine leaves nothing behind`, async ({
		page,
	}) => {
		const h = await mountHarness(page, {
			cut: resolve(here, './helpers/cut-engine-throws.ts'),
			coi: false,
			nodePolyfills: ['buffer', 'process', 'global'],
			esbuild: {loader: {'.wasm': 'binary'}},
		});
		const r = await h.run({phase: 'once', params: {engine, seeds: 60, saved}});
		expect(r.errors).toEqual([]);
		const t = r.results.engineThrows as Record<string, any>;
		const {wrong, errors, ...count} = t.twins;
		console.log(`[engine-throws] ${engine}: ${JSON.stringify(count)}`);

		// ---- twin chains, one of them hurt at random points: the same after every step ----
		expect(wrong).toEqual([]);
		expect(count.steps).toBeGreaterThan(400);
		expect(count.transactions).toBeGreaterThan(50);
		expect(count.batches).toBeGreaterThan(30);
		expect(count.cheats).toBeGreaterThan(30);
		expect(count.reloads).toBeGreaterThan(20);
		expect(count.traces).toBeGreaterThan(0);
		expect(count.reads).toBeGreaterThan(0);
		const names: Record<string, string> = {
			default: '@ethereumjs/evm',
			revm: 'revm-wasm',
			evm2: 'evm2-wasm',
		};
		const broke = (on: string, what: string, why: string) =>
			`-32000 the engine (${on}) failed on ${what}: ${why}. This is not a revert, and nothing it wrote was kept.`;
		const name = names[engine];
		for (const [on, what] of [
			[name, 'transaction HASH'],
			[name, 'this call'],
			['evm2', 'this trace'],
		])
			expect(
				errors.some((e: string) =>
					e.startsWith(broke(on, what, 'the state could not be read')),
				),
			).toBe(true);

		// ---- a queue: the one that breaks the engine goes, the others are mined ----
		const failed = (which: string) =>
			broke(name, `transaction ${which}`, 'no memory left');
		const {queues} = t;
		expect(queues.manual).toEqual({
			first: `${failed('THE SECOND')} The transaction is dropped, and its nonce can be used again. The others wait for the next block.`,
			after: {
				block: 0,
				got: 0,
				nonces: [0, 0, 0],
				slot: 0,
				status: 'waits,gone,waits,waits',
			},
			second: 'no error',
			then: {
				block: 1,
				got: 2,
				nonces: [1, 0, 1],
				slot: 0,
				status: 'mined,gone,waits,mined',
			},
		});
		// on a timer nobody hears it, and the block is mined without it
		const mined = {
			got: 2,
			nonces: [1, 0, 1],
			slot: 0,
			status: 'mined,gone,waits,mined',
		};
		expect(queues.interval).toEqual({
			first: 'no error',
			after: {block: 1, ...mined},
			second: 'no error',
			then: {block: 2, ...mined},
		});
		expect(queues.sync).toEqual({
			first: `${failed('THE OTHER')} The transaction is dropped, and its nonce can be used again. The others wait for the next block. The one this call sent does not wait: send it again.`,
			again: 'no error',
			block: 1,
			got: 1,
			nonces: [1, 0, 0],
			slot: 0,
		});
		expect(queues.stale).toEqual([
			'mined,gone',
			`${failed('THE THIRD')} The transaction is dropped, and its nonce can be used again. The others wait for the next block.`,
			'waits,waits',
			'mined,mined',
		]);
		expect(queues.itself).toBe(
			`${failed('ITSELF')} The transaction is dropped, and its nonce can be used again.`,
		);

		expect(queues.both).toEqual([
			`${failed('THE OTHER')} The transaction is dropped, and its nonce can be used again. The others wait for the next block. The one this call sent was refused: insufficient funds`,
			'waits,waits',
		]);
		expect(queues.replaced).toEqual([
			`${failed('THE NEW ONE')} The transaction is dropped, and the one it was to replace waits again. The others wait for the next block.`,
			'waits,waits',
			'no error',
			'mined,mined',
		]);

		// ---- an engine of the consumer's own (made of a wasm one): the one replaced waits again ----
		if (engine !== 'default') {
			const back = ['waits,waits', 'no error', 'mined,mined'];
			const onTimer = ['mined,waits', 'no error', 'mined,mined'];
			const unusable = expect.stringMatching(/carries no `recordedCalls`/);
			expect(t.own).toEqual({
				underAutomine: {
					next: [1, '-32000 nonce too high:', 0],
					again: ['no error', 0],
					unusable: expect.stringMatching(
						/^-32000 the engine .* failed on transaction THE FIRST: .*`recordedCalls`.* The one this call sent does not wait: send it again\.$/,
					),
					sentAgain: 'no error',
					turnedOn: [true, false, 'no error', true],
				},
				// a refusal keeps its own words
				refuses: ['undefined not this one', ...onTimer],
				silent: [unusable, ...back],
				silentOnTimer: [unusable, ...back],
			});
		}

		// ---- a bad request is no failure ----
		const negative = '-32602 value field cannot be negative, received -1';
		expect(t.badRequests).toEqual({
			'eth_call -1': negative,
			'eth_call "-1"': negative,
			'eth_estimateGas -1': negative,
			'eth_estimateGas "-1"': negative,
			'debug_traceCall a BigInt': '-32602 invalid call: value is 5n.',
			'debug_traceCall an entry that is null':
				'-32602 invalid call: accessList address is undefined.',
			'debug_traceCall keys that are no list':
				'-32602 invalid call: accessList storageKeys is "x".',
			'debug_traceCall an authorization that is null':
				'-32602 invalid call: authorization address is undefined.',
			'debug_traceCall no list':
				'-32602 invalid call: authorizationList is "x".',
		});

		// ---- chains that 0.18 hurt ----
		const opened = (block: number, nonce: number, to: number) => [
			'opened at block, nonce',
			block,
			nonce,
			'goes on to',
			to,
		];
		expect(t.hurt).toEqual([
			// the nonce and the gas of the transaction that failed were saved as spent
			['transaction, history', ...opened(2, 3, 4)],
			['transaction', ...opened(4, 5, 6)],
			['transaction, history, roots', ...opened(2, 3, 4)],
			['read, history', ...opened(2, 2, 4)],
			['read, roots', ...opened(2, 2, 4)],
			// Its blocks were mined on what the read had written, which no record says. 0.18
			// refuses it too.
			[
				'read',
				expect.stringMatching(/^webevm: refusing to load the saved chain/),
			],
		]);

		// ---- the precompile: one answer on every engine, and what a receipt says of it ----
		const {
			valid,
			'the zero polynomial': zero,
			...invalid
		} = t.precompile as Record<string, any>;
		const answer =
			'0x000000000000000000000000000000000000000000000000000000000000100073eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001';
		const good = {asked: 'no error', success: 1, answer, trace: 'no error'};
		expect(valid).toEqual({...good, gas: 97_228});
		expect(zero).toEqual({...good, gas: 75_816});
		for (const [what, seen] of Object.entries(invalid))
			expect({what, ...seen}).toMatchObject({
				what,
				asked: '3 execution reverted',
				success: 0,
				trace: 'no error',
			});
		expect(Object.values(invalid).map(({gas}) => gas)).toEqual([
			125_328, 127_328, 127_328, 127_328, 127_328, 127_328, 127_328, 127_328,
			127_328, 126_752, 127_312, 127_338, 124_226,
		]);
		await h.dispose();
	});
