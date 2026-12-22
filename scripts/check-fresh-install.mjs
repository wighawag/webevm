// Installs the packed webevm the way a consumer does, with no lockfile, and runs
// a node on every engine.
//
//   pnpm build && pnpm check:fresh-install
//
// Every other check in this repository runs on the lockfile's versions, so a
// dependency release that breaks webevm is invisible to them. That happened with
// @ethereumjs/statemanager 10.2.0: the suites were green while every fresh
// install was broken. This is a smoke test of the dependency ranges, not of
// behaviour, which the suites cover.
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const pkgDir = join(
	dirname(fileURLToPath(import.meta.url)),
	'..',
	'packages',
	'webevm',
);
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const app = mkdtempSync(join(tmpdir(), 'webevm-fresh-install-'));

const CONSUMER = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createNode} from 'webevm';
import {createRevmEngine} from 'webevm/revm';
import {createEvm2Engine} from 'webevm/evm2';
import {wasmUrl as revmUrl} from 'revm-wasm/wasm-url';
import {wasmUrl as evm2Url} from 'evm2-wasm/wasm-url';
import {privateKeyToAccount} from 'viem/accounts';

const bytes = (url) => readFileSync(fileURLToPath(url));
const engines = {
	'@ethereumjs/evm': () => undefined,
	'revm-wasm': () => createRevmEngine({wasm: bytes(revmUrl)}),
	'evm2-wasm': () => createEvm2Engine({wasm: bytes(evm2Url)}),
};
// The first of anvil's published test keys.
const account = privateKeyToAccount(
	'0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
// slot0 += 1, and return it.
const COUNTER = '0x6000546001018060005560005260206000f3';
const TO = '0x' + '22'.repeat(20);
const SLOT = '0x' + '0'.repeat(64);

for (const [id, make] of Object.entries(engines)) {
	const node = await createNode({
		engine: await make(),
		initialBalances: {[account.address]: 10n ** 18n},
	});
	const rpc = (method, ...params) => node.request({method, params});
	assert.equal(node.engine.id, id);
	await rpc('evm_setCode', TO, COUNTER);

	// A read runs, and leaves nothing behind.
	assert.equal(BigInt(await rpc('eth_call', {to: TO}, 'latest')), 1n);
	assert.equal(BigInt(await rpc('eth_getStorageAt', TO, SLOT, 'latest')), 0n);

	// A transaction runs, and its write stays.
	const raw = await account.signTransaction({
		type: 'eip1559',
		chainId: Number(await rpc('eth_chainId')),
		nonce: 0,
		to: TO,
		gas: 100_000n,
		maxFeePerGas: 2_000_000_000n,
		maxPriorityFeePerGas: 1_000_000_000n,
	});
	const receipt = await rpc('eth_sendRawTransactionSync', raw);
	assert.equal(receipt.status, '0x1');
	assert.equal(BigInt(await rpc('eth_getStorageAt', TO, SLOT, 'latest')), 1n);
	console.log(id + ': ok');
}
`;

const run = (command, args, cwd) =>
	execFileSync(command, args, {cwd, stdio: ['ignore', 'pipe', 'inherit']});
try {
	run('pnpm', ['pack', '--pack-destination', app], pkgDir);
	const tarball = readdirSync(app).find((f) => f.endsWith('.tgz'));
	writeFileSync(
		join(app, 'package.json'),
		JSON.stringify({private: true, type: 'module'}),
	);
	writeFileSync(join(app, 'consumer.mjs'), CONSUMER);
	run(
		'npm',
		[
			'install',
			'--no-audit',
			'--no-fund',
			`./${tarball}`,
			`evm2-wasm@${pkg.devDependencies['evm2-wasm']}`,
			`viem@${pkg.devDependencies.viem}`,
		],
		app,
	);
	console.log(
		run('npm', ['ls', '@ethereumjs/statemanager'], app).toString().trim(),
	);
	execFileSync('node', ['consumer.mjs'], {cwd: app, stdio: 'inherit'});
} finally {
	rmSync(app, {recursive: true, force: true});
}
