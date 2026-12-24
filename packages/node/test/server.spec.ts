import {test, expect} from '@playwright/test';
import {request as httpRequest} from 'node:http';
import {
	serveJsonRpc,
	type RequestFunction,
	type RpcServer,
} from '../src/server.js';

let server: RpcServer | undefined;
test.afterEach(() => server?.close());

async function serve(request: RequestFunction) {
	server = await serveJsonRpc(request, {host: '127.0.0.1', port: 0});
	return server;
}

const echo: RequestFunction = async ({method, params}) => {
	switch (method) {
		case 'nothing':
			return undefined;
		case 'revert':
			throw Object.assign(new Error('execution reverted'), {
				code: 3,
				data: '0xdeadbeef',
			});
		case 'crash':
			throw Object.assign(new Error('disk'), {code: 'ENOENT'});
		case 'throw a string':
			throw 'no';
		default:
			return {method, params};
	}
};

async function post(url: string, body: unknown) {
	const response = await fetch(url, {
		method: 'POST',
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
	const text = await response.text();
	return {
		status: response.status,
		body: text === '' ? undefined : JSON.parse(text),
	};
}

test('answers a request, and gives null for no result', async () => {
	const {url} = await serve(echo);
	expect(
		await post(url, {jsonrpc: '2.0', id: 7, method: 'a', params: [1]}),
	).toEqual({
		status: 200,
		body: {jsonrpc: '2.0', id: 7, result: {method: 'a', params: [1]}},
	});
	// no params, and an id of 0, which is an id
	expect((await post(url, {id: 0, method: 'a'})).body).toEqual({
		jsonrpc: '2.0',
		id: 0,
		result: {method: 'a', params: []},
	});
	expect((await post(url, {id: 1, method: 'nothing'})).body).toEqual({
		jsonrpc: '2.0',
		id: 1,
		result: null,
	});
});

test('an error keeps its code, its message and its data', async () => {
	const {url} = await serve(echo);
	const errorOf = async (method: string) =>
		(await post(url, {id: 1, method})).body.error;
	expect(await errorOf('revert')).toEqual({
		code: 3,
		message: 'execution reverted',
		data: '0xdeadbeef',
	});
	expect(await errorOf('crash')).toEqual({code: -32603, message: 'disk'});
	expect(await errorOf('throw a string')).toEqual({
		code: -32603,
		message: 'no',
	});
});

test('answers a batch in its order, without its notifications', async () => {
	const {url} = await serve(echo);
	const {body} = await post(url, [
		{id: 1, method: 'a'},
		{method: 'a notification'},
		{id: 2, method: 'revert'},
		17,
	]);
	expect(
		body.map((a: any) => [a.id, a.result?.method ?? a.error.code]),
	).toEqual([
		[1, 'a'],
		[2, 3],
		[null, -32600],
	]);
	expect(await post(url, [{method: 'a'}, {method: 'b'}])).toEqual({
		status: 204,
	});
	expect(await post(url, {method: 'a'})).toEqual({status: 204});
	expect((await post(url, [])).body.error.code).toBe(-32600);
});

test('refuses what is not JSON-RPC', async () => {
	const {url} = await serve(echo);
	expect((await post(url, '{')).body.error.code).toBe(-32700);
	expect((await post(url, 'null')).body.error.code).toBe(-32600);
	expect((await post(url, {id: 3})).body).toMatchObject({
		id: 3,
		error: {code: -32600},
	});
	expect(
		(await post(url, {id: 3, method: 'a', params: {b: 1}})).body,
	).toMatchObject({
		id: 3,
		error: {code: -32602},
	});
	expect((await fetch(url)).status).toBe(405);
});

test('a page of any origin may call it', async () => {
	const {url} = await serve(echo);
	const preflight = await fetch(url, {
		method: 'OPTIONS',
		headers: {
			origin: 'https://example.org',
			'access-control-request-method': 'POST',
			'access-control-request-headers': 'content-type',
		},
	});
	expect(preflight.status).toBe(204);
	expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
	expect(preflight.headers.get('access-control-allow-methods')).toContain(
		'POST',
	);
	expect(preflight.headers.get('access-control-allow-headers')).toBe('*');
	const answered = await fetch(url, {
		method: 'POST',
		body: '{"id":1,"method":"a"}',
	});
	expect(answered.headers.get('access-control-allow-origin')).toBe('*');
});

test('names the port that is taken', async () => {
	const {port} = await serve(echo);
	await expect(serveJsonRpc(echo, {host: '127.0.0.1', port})).rejects.toThrow(
		`port ${port} is already in use`,
	);
});

test('closing answers what it can, and does not wait for ever for the rest', async () => {
	const {url, close} = await serve(async ({method}) => {
		await new Promise((r) =>
			setTimeout(r, method === 'short' ? 100 : 60_000).unref(),
		);
		return method;
	});
	const short = post(url, {id: 1, method: 'short'});
	const long = post(url, {id: 2, method: 'long'}).then(
		() => 'answered',
		() => 'cut',
	);
	await new Promise((r) => setTimeout(r, 30));
	const start = Date.now();
	await close();
	expect(Date.now() - start).toBeLessThan(5_000);
	expect((await short).body.result).toBe('short');
	expect(await long).toBe('cut');
});

test('a client that leaves while sending does not stop the server', async () => {
	const {url, port} = await serve(echo);
	const leaving = httpRequest({
		port,
		host: '127.0.0.1',
		method: 'POST',
		headers: {'content-length': 100},
	});
	leaving.on('error', () => {});
	leaving.write('{');
	await new Promise((r) => setTimeout(r, 50));
	leaving.destroy();
	await new Promise((r) => setTimeout(r, 50));
	expect((await post(url, {id: 1, method: 'a'})).status).toBe(200);
});
