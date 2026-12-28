/**
 * server.ts: JSON-RPC 2.0 over HTTP, in front of one `request` function.
 */
import {createServer, type Server, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';

export interface RpcRequest {
	method: string;
	params?: unknown[];
}

export type RequestFunction = (request: RpcRequest) => Promise<unknown>;

/** What a failed request answers with, as a JSON-RPC error has it. */
export interface RpcFailure {
	code: number;
	message: string;
	data?: unknown;
}

export interface RpcServer {
	readonly url: string;
	readonly port: number;
	/** Stop listening. A request being answered gets a moment to finish. */
	close(): Promise<void>;
}

/** How long a request still being answered may hold `close`. */
const CLOSE_GRACE_MS = 500;

/** The JSON-RPC error of whatever a provider threw. */
export function failureOf(error: unknown): RpcFailure {
	const {code, message, data} = (error ?? {}) as Partial<RpcFailure>;
	return {
		// The codes of Node's own errors are strings, and are not JSON-RPC's.
		code: typeof code === 'number' && Number.isInteger(code) ? code : -32603,
		message: typeof message === 'string' ? message : String(error),
		...(data === undefined ? {} : {data}),
	};
}

const refusal = (id: unknown, code: number, message: string) => ({
	jsonrpc: '2.0',
	id: typeof id === 'string' || typeof id === 'number' ? id : null,
	error: {code, message},
});

/** `webevmRecordingTracer` answers bytes, which JSON writes as an object. */
function inJSON(result: unknown): unknown {
	const {events} = (result ?? {}) as {events?: unknown};
	return events instanceof Uint8Array
		? {
				...(result as object),
				events: `0x${Buffer.from(events.buffer, events.byteOffset, events.byteLength).toString('hex')}`,
			}
		: result;
}

/** The answer to one message, or `undefined` for a notification, which gets none. */
async function answer(
	request: RequestFunction,
	message: unknown,
): Promise<object | undefined> {
	if (
		typeof message !== 'object' ||
		message === null ||
		typeof (message as {method?: unknown}).method !== 'string'
	)
		return refusal(
			(message as {id?: unknown} | null)?.id,
			-32600,
			'Invalid Request',
		);
	const {id, method, params} = message as {
		id?: unknown;
		method: string;
		params?: unknown;
	};
	if (params !== undefined && params !== null && !Array.isArray(params))
		return refusal(id, -32602, 'Invalid params: they must be an array');
	let outcome: {result: unknown} | {error: RpcFailure};
	try {
		const result = await request({method, params: params ?? []});
		outcome = {result: result === undefined ? null : inJSON(result)};
	} catch (error) {
		outcome = {error: failureOf(error)};
	}
	return id === undefined ? undefined : {jsonrpc: '2.0', id, ...outcome};
}

/** The answer to a body, which is one message or a batch of them. */
async function answerBody(
	request: RequestFunction,
	body: string,
): Promise<object | undefined> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return refusal(null, -32700, 'Parse error');
	}
	if (!Array.isArray(parsed)) return answer(request, parsed);
	if (parsed.length === 0) return refusal(null, -32600, 'Invalid Request');
	const answers = await Promise.all(parsed.map((m) => answer(request, m)));
	const given = answers.filter((a) => a !== undefined);
	return given.length > 0 ? given : undefined;
}

function send(response: ServerResponse, status: number, body?: object) {
	if (body === undefined) {
		response.writeHead(status).end();
		return;
	}
	let text: string;
	try {
		text = JSON.stringify(body);
	} catch {
		// Past what a string can hold in Node, half a gigabyte: a trace can be that long.
		const id = Array.isArray(body) ? null : (body as {id?: unknown}).id;
		text = JSON.stringify(
			refusal(
				id,
				-32000,
				'the answer is too large to be sent. A trace can be asked for in parts: with fewer things in it, or with limit and offset',
			),
		);
	}
	const bytes = Buffer.from(text);
	response
		.writeHead(status, {
			'content-type': 'application/json',
			// Without it Node sends the body in chunks, which SolDB's client does not read.
			'content-length': bytes.length,
		})
		.end(bytes);
}

function listen(server: Server, port: number, host: string): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once('error', (error: NodeJS.ErrnoException) =>
			reject(
				error.code === 'EADDRINUSE'
					? new Error(
							`port ${port} is already in use on ${host}: another node may be running there. ` +
								`Stop it, or choose another port with --port.`,
						)
					: error,
			),
		);
		server.listen(port, host, () => resolve());
	});
}

/** Serve `request` as JSON-RPC over HTTP. Port 0 takes a free one. */
export async function serveJsonRpc(
	request: RequestFunction,
	{host, port}: {host: string; port: number},
): Promise<RpcServer> {
	const server = createServer(async (incoming, response) => {
		// A web page on any origin may call a dev node, as with anvil and Hardhat.
		response.setHeader('access-control-allow-origin', '*');
		if (incoming.method === 'OPTIONS') {
			response.setHeader('access-control-allow-methods', 'POST, OPTIONS');
			response.setHeader('access-control-allow-headers', '*');
			response.setHeader('access-control-max-age', '86400');
			send(response, 204);
			return;
		}
		if (incoming.method !== 'POST') {
			send(response, 405, refusal(null, -32600, 'JSON-RPC takes a POST'));
			return;
		}
		try {
			const chunks: Buffer[] = [];
			for await (const chunk of incoming) chunks.push(chunk);
			const body = await answerBody(request, Buffer.concat(chunks).toString());
			send(response, body === undefined ? 204 : 200, body);
		} catch {
			// The client went away while it was sending.
			response.destroy();
		}
	});
	await listen(server, port, host);
	const bound = (server.address() as AddressInfo).port;
	return {
		url: `http://${host.includes(':') ? `[${host}]` : host}:${bound}`,
		port: bound,
		close: () =>
			new Promise((resolve) => {
				const force = setTimeout(
					() => server.closeAllConnections(),
					CLOSE_GRACE_MS,
				);
				server.close(() => {
					clearTimeout(force);
					resolve();
				});
				server.closeIdleConnections();
			}),
	};
}
