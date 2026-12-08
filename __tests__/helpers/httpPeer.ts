import {
	Agent,
	getGlobalDispatcher,
	MockAgent,
	setGlobalDispatcher,
} from "undici";

/** Bytes emitted by native fetch, including its streaming request bodies. */
export async function readHttpRequestBody(request: {
	body?: unknown;
}): Promise<Buffer<ArrayBuffer>> {
	const body = request.body;
	const chunks: Uint8Array[] = [];
	if (typeof body === "string") chunks.push(Buffer.from(body));
	else if (body instanceof Uint8Array) chunks.push(body);
	else if (body !== undefined && body !== null) {
		for await (const chunk of body as AsyncIterable<Uint8Array>)
			chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/** Consume the actual request bytes at the remote peer, then use the platform
 * multipart parser. This checks serialization as well as FormData assembly. */
export async function readMultipartRequest(request: {
	headers?: unknown;
	body?: unknown;
}): Promise<FormData> {
	const headers = new Headers(request.headers as Record<string, string>);
	return new Response(await readHttpRequestBody(request), {
		headers,
	}).formData();
}

/** The one process-wide fetch dispatcher a peer installs. Peers started
 * together (a `Promise.all` of readings) take it in turn: two installed at once
 * would send one peer's request to the other, whose reply it already consumed.
 * A peer started inside another's run is that run's own, and runs at once. */
let dispatcherTurn: Promise<void> = Promise.resolve();
const holdsDispatcher = new AsyncLocalStorage<true>();

async function withDispatcherTurn<T>(run: () => Promise<T>): Promise<T> {
	if (holdsDispatcher.getStore()) return run();
	const before = dispatcherTurn;
	let release: () => void = () => {};
	dispatcherTurn = new Promise<void>((resolve) => {
		release = resolve;
	});
	await before;
	try {
		return await holdsDispatcher.run(true, run);
	} finally {
		release();
	}
}

/** Real fetch request construction and response parsing, with only the remote
 * HTTP peer controlled. Unexpected destinations cannot reach the network.
 * Inspect call history as well as pending replies: a client may catch a refused
 * unexpected request and turn it into an ordinary failure result. */
export function withHttpPeer<T>(
	run: (peer: MockAgent) => Promise<T>,
): Promise<T> {
	return withDispatcherTurn(() => withHttpPeerNow(run));
}

async function withHttpPeerNow<T>(
	run: (peer: MockAgent) => Promise<T>,
): Promise<T> {
	const previous = getGlobalDispatcher();
	const peer = new MockAgent({ enableCallHistory: true });
	peer.disableNetConnect();
	setGlobalDispatcher(peer);
	try {
		const result = await run(peer);
		peer.assertNoPendingInterceptors();
		return result;
	} finally {
		setGlobalDispatcher(previous);
		await peer.close();
	}
}

/** Exercise native HTTP streaming over a real loopback socket. Only the named
 * HQ host can connect; the transport remaps that host to this HTTP peer without
 * TLS. This proves request/body/socket lifetime, not TLS configuration. */
export function withSocketHttpPeer<T>(
	hostname: string,
	onRequest: RequestListener,
	run: () => Promise<T>,
): Promise<T> {
	return withDispatcherTurn(() =>
		withSocketHttpPeerNow(hostname, onRequest, run),
	);
}

async function withSocketHttpPeerNow<T>(
	hostname: string,
	onRequest: RequestListener,
	run: () => Promise<T>,
): Promise<T> {
	const server = createServer(onRequest);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("Missing HTTP peer port");
	const previous = getGlobalDispatcher();
	const dispatcher = new Agent({
		connect(options, callback) {
			if (options.hostname !== hostname) {
				callback(new Error("Unexpected HTTP destination"), null);
				return;
			}
			const socket = createConnection({
				host: "127.0.0.1",
				port: address.port,
			});
			const failed = (error: Error) => callback(error, null);
			socket.once("error", failed);
			socket.once("connect", () => {
				socket.off("error", failed);
				callback(null, socket);
			});
		},
	});
	setGlobalDispatcher(dispatcher);
	try {
		return await run();
	} finally {
		setGlobalDispatcher(previous);
		await dispatcher.destroy();
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
}

import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, type RequestListener } from "node:http";
import { createConnection } from "node:net";
