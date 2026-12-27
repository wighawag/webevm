/** Serves the page of the tests, under a policy as strict as an app can have. */
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import type {AddressInfo} from 'node:net';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const {resolve} = createRequire(import.meta.url);

export const POLICY = [
	"default-src 'none'",
	"script-src 'self' 'wasm-unsafe-eval'",
	"style-src 'self'",
	"connect-src 'self'",
	"require-trusted-types-for 'script'",
	"trusted-types 'none'",
].join('; ');

export async function bundle() {
	const {outputFiles} = await build({
		entryPoints: [at('app.ts')],
		bundle: true,
		write: false,
		format: 'esm',
		target: 'es2022',
		define: {global: 'globalThis', 'process.env.NODE_DEBUG': '""'},
	});
	return outputFiles[0].text;
}

export async function serve() {
	const files: Record<string, [type: string, body: string | Buffer]> = {
		'/': [
			'text/html; charset=utf-8',
			'<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>An app</title><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/app.css"><script type="module" src="/app.js"></script><body><button id="move">Move</button><main></main></body></html>',
		],
		'/app.js': ['text/javascript', await bundle()],
		'/app.css': ['text/css', 'main{height:700px}'],
		'/style.css': ['text/css', readFileSync(at('../../src/style.css'))],
		'/solidity_debug.wasm': [
			'application/wasm',
			readFileSync(resolve('solidity-debug-wasm/solidity_debug.wasm')),
		],
		'/evm2.wasm': [
			'application/wasm',
			readFileSync(resolve('evm2-wasm/evm2.wasm')),
		],
	};
	const server = createServer((request, response) => {
		const [type, body] = files[request.url!] ?? [];
		response.writeHead(body === undefined ? 404 : 200, {
			'content-type': type ?? 'text/plain',
			'content-security-policy': POLICY,
		});
		response.end(body);
	}).listen(0, '127.0.0.1');
	await new Promise((done) => server.once('listening', done));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
		close: () => server.close(),
	};
}
