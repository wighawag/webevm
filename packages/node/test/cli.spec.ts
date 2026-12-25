/** The command itself, built: run `pnpm build` first (`pnpm install` does). */
import {test, expect} from '@playwright/test';
import {spawn, type ChildProcess} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {toFunctionSelector} from 'viem';

const cli = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/cli.js');
const children: ChildProcess[] = [];
test.afterEach(() =>
	children.splice(0).forEach((child) => child.kill('SIGKILL')),
);

function run(args: string[], cwd?: string) {
	const child = spawn(process.execPath, [cli, ...args], {cwd});
	children.push(child);
	const run = {
		child,
		out: '',
		err: '',
		exit: new Promise<number | null>((r) => child.on('close', r)),
		url: async () => {
			await expect
				.poll(() => run.out + run.err)
				.toMatch(/Listening on|webevm-node: /);
			return /Listening on (\S+)/.exec(run.out)?.[1] ?? run.err;
		},
	};
	child.stdout.on('data', (d) => (run.out += d));
	child.stderr.on('data', (d) => (run.err += d));
	return run;
}

const ask = (url: string, method: string, params: unknown[] = []) =>
	fetch(url, {
		method: 'POST',
		body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
	})
		.then((r) => r.json())
		.then((r: any) => r.result ?? r.error);

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
	test(`${signal} stops it, on an interval too`, async () => {
		const node = run([
			'--port',
			'0',
			'--block-time',
			'0.05',
			'--chain-id',
			'313370000000001',
		]);
		expect(await ask(await node.url(), 'eth_chainId')).toBe(
			`0x${(313370000000001).toString(16)}`,
		);
		node.child.kill(signal);
		expect(await node.exit).toBe(0);
		expect(node.err).toBe('');
	});

test('says that the port is taken, and exits', async () => {
	const first = run(['-p', '0']);
	const port = new URL(await first.url()).port;
	const second = run(['-p', port]);
	expect(await second.exit).toBe(1);
	expect(second.err).toContain(`webevm-node: port ${port} is already in use`);
});

test('loads hooks from the folder it runs in, and prints their lines', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'webevm-node-'));
	try {
		writeFileSync(
			join(dir, 'hook.mjs'),
			`export default ({chainId}) => ({onEntry: (entry) => [entry.kind + ' on ' + chainId]});`,
		);
		writeFileSync(join(dir, 'nothing.mjs'), 'export const a = 1;');
		const node = run(['-p', '0', '--hook', './hook.mjs'], dir);
		await ask(await node.url(), 'eth_newFilter', [{}]);
		await expect
			.poll(() => node.out)
			.toContain('(reported once)\n  unsupported on 31337\n');

		const wrong = run(['-p', '0', '--hook', './nothing.mjs'], dir);
		expect(await wrong.exit).toBe(1);
		expect(wrong.err).toContain(
			'the hook ./nothing.mjs must export by default',
		);
		// Packages of the folder: one that only exports ES modules, one that exports both.
		for (const [name, exports] of [
			['esm-only', {import: './hook.mjs'}],
			['dual', {import: './hook.mjs', require: './hook.cjs'}],
		] as const) {
			const folder = join(dir, 'node_modules', name);
			mkdirSync(folder, {recursive: true});
			writeFileSync(
				join(folder, 'package.json'),
				JSON.stringify({name, exports: {'.': exports}}),
			);
			writeFileSync(
				join(folder, 'hook.mjs'),
				`export default {onEntry: () => ['from ${name}']};`,
			);
			writeFileSync(join(folder, 'hook.cjs'), 'throw new Error();');
			const packaged = run(['-p', '0', '--hook', name], dir);
			await ask(await packaged.url(), 'eth_newFilter', [{}]);
			await expect.poll(() => packaged.out).toContain(`  from ${name}\n`);
			expect(packaged.err).toBe('');
		}
		writeFileSync(
			join(dir, 'compiled.cjs'),
			`exports.__esModule = true; exports.default = {onEntry: () => ['compiled']};`,
		);
		const compiled = run(['-p', '0', '--hook', './compiled.cjs'], dir);
		await ask(await compiled.url(), 'eth_newFilter', [{}]);
		await expect.poll(() => compiled.out).toContain('  compiled\n');

		const missing = run(['-p', '0', '--hook', 'no-such-package'], dir);
		expect(await missing.exit).toBe(1);
		expect(missing.err).toContain(
			'the hook no-such-package could not be loaded',
		);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('--deployments names what the records of its own chain say', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'webevm-node-'));
	try {
		const node = run(['-p', '0', '--deployments', './records'], dir);
		const url = await node.url();
		const {hash} = await ask(url, 'eth_getBlockByNumber', ['0x0', false]);
		const [from, to] = await ask(url, 'eth_accounts');
		mkdirSync(join(dir, 'records'));
		const write = (file: string, content: unknown) =>
			writeFileSync(join(dir, 'records', file), JSON.stringify(content));
		write('.chain', {chainId: '31337', genesisHash: hash});
		const poke = {type: 'function', name: 'poke', inputs: [], outputs: []};
		write('Registry.json', {address: to, abi: [poke]});
		const data = toFunctionSelector('poke()');
		await ask(url, 'eth_sendTransaction', [{from, to, data}]);
		await expect.poll(() => node.out).toContain('\n  Registry.poke()\n');
		expect(node.err).toBe('');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('explains itself, and refuses what it does not know', async () => {
	const help = run(['--help']);
	expect(await help.exit).toBe(0);
	expect(help.out).toContain('--block-time');
	const typo = run(['--prot', '1']);
	expect(await typo.exit).toBe(1);
	expect(typo.err).toContain('--prot');
	const word = run(['--port', 'abc']);
	expect(await word.exit).toBe(1);
	expect(word.err).toContain('--port takes a number');
});
