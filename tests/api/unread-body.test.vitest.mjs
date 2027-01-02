/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/api/unread-body.test.vitest.mjs
 *	@Date: 2027-01-01T17:22:46-08:00 (1798852966)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-01T18:00:21-08:00 (1798855221)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Closing a stream cancels the upstream's response body, also when nothing has read from it: exactly once, with one usage
 * report and a released pool slot.
 */
import { once } from "node:events";
import http from "node:http";
import { PassThrough, pipeline, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAll, collect, fakeTransport, make } from "../helpers/translator.mjs";
import { anthropicSse, openaiSse } from "../helpers/streams.mjs";
import { event as frame } from "../helpers/eventstream.mjs";
import { mockMcp } from "../helpers/mock-mcp.mjs";
import { drop, release } from "../../src/lib/source.mjs";

const servers = [];
afterEach(async () => {
	await closeAll();
	while (servers.length > 0) await servers.pop().close();
});

const chunk = (delta, finish = null) => ({
	id: "chatcmpl-1",
	object: "chat.completion.chunk",
	created: 1,
	model: "m",
	choices: [{ index: 0, delta, finish_reason: finish }]
});
const CHAT = openaiSse([
	chunk({ role: "assistant", content: "" }),
	chunk({ content: "Hi" }),
	chunk({}, "stop"),
	{ ...chunk({}), choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
	"[DONE]"
]);
const CLAUDE = anthropicSse(
	[
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "c",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 7, output_tokens: 1 }
			}
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
		{ type: "message_stop" }
	].map((data) => ({ data }))
);
const CONVERSE = Buffer.concat([
	frame("messageStart", { role: "assistant" }),
	frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Hi" } }),
	frame("contentBlockStop", { contentBlockIndex: 0 }),
	frame("messageStop", { stopReason: "end_turn" }),
	frame("metadata", { usage: { inputTokens: 7, outputTokens: 2, totalTokens: 9 } })
]);
const SUMMARY = {
	id: "c",
	object: "chat.completion",
	created: 1,
	model: "m",
	choices: [{ index: 0, message: { role: "assistant", content: "short" }, finish_reason: "stop" }],
	usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
};

const UPSTREAMS = [
	{ name: "a", url: "http://vllm.test", backend: "vllm", api: "chat", models: ["m"], settings: { topK: false } },
	{ name: "c", url: "http://claude.test", backend: "anthropic", models: ["c"] },
	{ name: "b", url: "http://bedrock.test", backend: "bedrock", region: "us-east-1", apiKey: "test-key", models: ["amazon.nova-pro-v1:0"] }
];

/**
 * A response body that counts how often it is cancelled.
 * @param {string | Buffer} content - Its bytes.
 * @param {object} [options] - `{ end, cancel }`: whether the body ends after its bytes (else it stays open) and what cancelling it does.
 * @returns {{stream: ReadableStream, cancels: number}} The body and its count.
 */
function counted(content, { end = false, cancel } = {}) {
	const body = { cancels: 0 };
	body.stream = new ReadableStream({
		start(controller) {
			body.controller = controller;
			controller.enqueue(Buffer.from(content));
			if (end) controller.close();
		},
		cancel() {
			body.cancels++;
			return cancel?.();
		}
	});
	return body;
}

const long = "word ".repeat(400);
const compact = {
	input: [
		{ role: "user", content: `first ${long}` },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: `answer ${long}` }] },
		{ role: "user", content: "now" }
	],
	context_management: [{ type: "compaction", compact_threshold: 10 }]
};
const messages = { messages: [{ role: "user", content: "hi" }] };
const anthropic = { max_tokens: 16, ...messages };

/**
 * A translator whose streamed replies have counting bodies.
 * @param {object} [options] - `{ front, capture, body }`: `body` is passed to {@link counted}.
 * @returns {Promise<any>} Pieces.
 */
async function boot({ front = "openai", capture = false, body: shape } = {}) {
	const bodies = [];
	const reports = [];
	const transport = fakeTransport((url, init) => {
		const streamed = url.includes("bedrock") ? url.endsWith("stream") : JSON.parse(init.body).stream === true;
		if (!streamed) return { body: SUMMARY };
		const [content, type] = url.includes("claude")
			? [CLAUDE, "text/event-stream"]
			: url.includes("bedrock")
				? [CONVERSE, "application/vnd.amazon.eventstream"]
				: [CHAT, "text/event-stream"];
		const body = counted(content, shape);
		bodies.push(body);
		return new Response(body.stream, { status: 200, headers: { "content-type": type } });
	});
	const api = await make({
		front,
		upstreams: UPSTREAMS,
		detect: false,
		transport,
		serverTools: { mcp: { hosts: ["127.0.0.1"] } },
		...(capture ? { capture: () => {} } : {})
	});
	return {
		api,
		bodies,
		reports,
		onUsage: (report) => reports.push(report),
		inflight: () => api.endpoint.status().endpoints.reduce((sum, entry) => sum + entry.inflight, 0)
	};
}

/** Wait for the one usage report and the released slots. */
async function settled(pieces) {
	await vi.waitFor(() => expect(pieces.reports).toHaveLength(1));
	await vi.waitFor(() => expect(pieces.inflight()).toBe(0));
	expect(pieces.reports).toHaveLength(1);
}

/** Open a plain stream. */
async function open(pieces, request, options = {}) {
	return (await pieces.api.send({ stream: true, ...request }, { onUsage: pieces.onUsage, ...options })).stream;
}

/** Open a Responses request: the `send` stream and the converted one. */
async function responses(pieces, request) {
	const { openai } = pieces.api.convert;
	const { body, state } = openai.responses.to.openai.chat.request({ model: "m", stream: true, ...request });
	const stream = await open(pieces, body, { wire: "responses" });
	return { stream, converted: openai.chat.to.openai.responses.stream(stream, state) };
}

describe.each([
	["off", false],
	["on", true]
])("capture %s", (_name, capture) => {
	describe.each([
		["the Anthropic front, converted", "anthropic", { model: "m", ...anthropic }],
		["the Anthropic front, passed through", "anthropic", { model: "c", ...anthropic }],
		["the OpenAI front, converted", "openai", { model: "c", ...messages }],
		["the OpenAI front, passed through", "openai", { model: "m", ...messages }],
		["a Bedrock event stream", "openai", { model: "amazon.nova-pro-v1:0", ...messages }]
	])("%s", (_kind, front, request) => {
		it("cancels the body of a stream closed before it is read", async () => {
			const pieces = await boot({ front, capture });
			const stream = await open(pieces, request);
			await stream.return();
			await stream.return();
			await settled(pieces);
			expect(pieces.bodies.map((body) => body.cancels)).toEqual([1]);
		});

		it("cancels the body once when closed after one event", async () => {
			const pieces = await boot({ front, capture });
			const stream = await open(pieces, request);
			await expect(stream.next()).resolves.toMatchObject({ done: false });
			await stream.return();
			await settled(pieces);
			expect(pieces.bodies.map((body) => body.cancels)).toEqual([1]);
		});

		it("does not cancel a body read to its end", async () => {
			const pieces = await boot({ front, capture, body: { end: true } });
			expect((await collect(await open(pieces, request))).length).toBeGreaterThan(0);
			await settled(pieces);
			expect(pieces.reports[0]).toMatchObject({ reason: "done", complete: true, input_tokens: 7, output_tokens: 2 });
			expect(pieces.bodies.map((body) => body.cancels)).toEqual([0]);
		});
	});

	it("cancels the body when /v1/responses is closed before it is read", async () => {
		const pieces = await boot({ capture });
		await (await responses(pieces, { input: "hi" })).converted.return();
		await settled(pieces);
		expect(pieces.bodies.map((body) => body.cancels)).toEqual([1]);
	});

	it.each([
		["compaction", () => compact],
		[
			"an mcp tool",
			(mcp) => ({ input: "hi", tools: [{ type: "mcp", server_label: "docs", server_url: mcp.url, require_approval: "never" }] })
		]
	])("cancels the body when %s is closed after its own first item", async (_kind, request) => {
		const mcp = await mockMcp();
		servers.push(mcp);
		const pieces = await boot({ capture });
		const { stream } = await responses(pieces, request(mcp));
		const first = await stream.next();
		expect(first.value.data.llmt_items).toHaveLength(1);
		expect(pieces.bodies).toHaveLength(1);
		await stream.return();
		await settled(pieces);
		expect(pieces.bodies[0].cancels).toBe(1);
	});

	it("cancels both bodies of a fan-out of two", async () => {
		const pieces = await boot({ capture });
		const stream = await open(pieces, { model: "c", n: 2, ...messages });
		await stream.return();
		await settled(pieces);
		expect(pieces.bodies.map((body) => body.cancels)).toEqual([1, 1]);
	});
});

describe("closing an unread stream", () => {
	const request = { model: "m", ...messages };

	it("succeeds, and reports, when cancelling the body fails", async () => {
		const pieces = await boot({ body: { cancel: () => Promise.reject(new Error("cannot cancel")) } });
		const stream = await open(pieces, request);
		await expect(stream.return()).resolves.toMatchObject({ done: true });
		await settled(pieces);
		expect(pieces.bodies[0].cancels).toBe(1);
	});

	it.each([
		["locked", (body) => body.stream.getReader()],
		["errored", (body) => body.controller.error(new Error("broken"))],
		["already cancelled", (body) => body.stream.cancel()]
	])("succeeds when the body is %s", async (_kind, spoil) => {
		const pieces = await boot();
		const stream = await open(pieces, request);
		spoil(pieces.bodies[0]);
		const before = pieces.bodies[0].cancels;
		await expect(stream.return()).resolves.toMatchObject({ done: true });
		await settled(pieces);
		expect(pieces.bodies[0].cancels).toBe(before);
	});

	it("succeeds when the reply has no body", async () => {
		const reports = [];
		const api = await make({
			upstreams: UPSTREAMS,
			detect: false,
			transport: fakeTransport(() => new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } }))
		});
		const { stream } = await api.send({ stream: true, ...request }, { onUsage: (report) => reports.push(report) });
		await expect(stream.return()).resolves.toMatchObject({ done: true });
		await vi.waitFor(() => expect(reports).toHaveLength(1));
	});

	it("cancels the body after the caller aborted", async () => {
		const pieces = await boot();
		const controller = new AbortController();
		const stream = await open(pieces, request, { signal: controller.signal });
		controller.abort();
		await stream.return();
		await settled(pieces);
		expect(pieces.reports[0].reason).toBe("aborted");
		expect(pieces.bodies[0].cancels).toBe(1);
	});

	it("closes the upstream's connection", async () => {
		let dropped;
		const closed = new Promise((resolve) => (dropped = resolve));
		const server = http.createServer((req, res) => {
			req.resume();
			res.on("close", dropped);
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(openaiSse([chunk({ content: "Hi" })]));
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		servers.push({
			close: () => {
				server.closeAllConnections();
				return new Promise((resolve) => server.close(resolve));
			}
		});
		const api = await make({
			upstreams: [{ name: "a", url: `http://127.0.0.1:${server.address().port}`, backend: "vllm", api: "chat", models: ["m"] }],
			detect: false
		});
		const { stream } = await api.send({ stream: true, ...request });
		await stream.return();
		await closed;
	});
});

/**
 * A local upstream that holds its answer open, and a transport that hands out its `node:http` response as the body.
 * @param {(response: http.IncomingMessage) => Readable} wrap - What the body is made of the response.
 * @param {boolean} capture - Capture on.
 * @param {boolean} end - The upstream ends its answer.
 * @returns {Promise<any>} Pieces.
 */
async function nodeUpstream(wrap, capture, end = false) {
	let dropped;
	const closed = new Promise((resolve) => (dropped = resolve));
	const server = http.createServer((req, res) => {
		req.resume();
		res.on("close", dropped);
		res.writeHead(200, { "content-type": "text/event-stream" });
		if (end) res.end(CHAT);
		else res.write(openaiSse([chunk({ content: "Hi" })]));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	servers.push({
		close: () => {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		}
	});
	const bodies = [];
	const reports = [];
	const transport = (url, init) =>
		new Promise((resolve) => {
			const call = http.request(url, { method: init.method, headers: init.headers }, (response) => {
				const body = wrap(response);
				bodies.push(body);
				resolve({ ok: true, status: response.statusCode, headers: new Headers(response.headers), body });
			});
			call.end(init.body);
		});
	const api = await make({
		upstreams: [{ name: "a", url: `http://127.0.0.1:${server.address().port}`, backend: "vllm", api: "chat", models: ["m"] }],
		detect: false,
		transport,
		...(capture ? { capture: () => {} } : {})
	});
	return {
		api,
		bodies,
		reports,
		closed,
		onUsage: (report) => reports.push(report),
		inflight: () => api.endpoint.status().endpoints[0].inflight
	};
}

describe.each([
	["the response itself", (response) => response],
	["a stream the response is piped into", (response) => pipeline(response, new PassThrough(), () => {})]
])("a Node stream body: %s", (_name, wrap) => {
	describe.each([
		["off", false],
		["on", true]
	])("capture %s", (_label, capture) => {
		const request = { model: "m", ...messages };

		it("is destroyed when the stream is closed before it is read", async () => {
			const pieces = await nodeUpstream(wrap, capture);
			await (await open(pieces, request)).return();
			await pieces.closed;
			await settled(pieces);
			expect(pieces.bodies[0].destroyed).toBe(true);
		});

		it("is destroyed when the stream is closed after one event", async () => {
			const pieces = await nodeUpstream(wrap, capture);
			const stream = await open(pieces, request);
			await expect(stream.next()).resolves.toMatchObject({ done: false });
			await stream.return();
			await pieces.closed;
			await settled(pieces);
			expect(pieces.bodies[0].destroyed).toBe(true);
		});

		it("is read to its end", async () => {
			const pieces = await nodeUpstream(wrap, capture, true);
			expect((await collect(await open(pieces, request))).length).toBeGreaterThan(0);
			await pieces.closed;
			await settled(pieces);
			expect(pieces.reports[0]).toMatchObject({ reason: "done", complete: true, input_tokens: 7, output_tokens: 2 });
		});
	});
});

describe("a cancel that fails or never settles", () => {
	const request = { model: "m", ...messages };

	it.each([
		["never settles", () => new Promise(() => {})],
		[
			"throws",
			() => {
				throw new Error("cannot cancel");
			}
		]
	])("does not hold or fail an unread return() when cancel() %s", async (_name, cancel) => {
		for (const model of ["m", "c"]) {
			const pieces = await boot({ body: { cancel } });
			const stream = await open(pieces, { model, ...messages });
			await expect(stream.return()).resolves.toMatchObject({ done: true });
			await settled(pieces);
			expect(pieces.bodies[0].cancels).toBe(1);
		}
	});

	it.each([
		["never settles", () => new Promise(() => {})],
		[
			"throws",
			() => {
				throw new Error("cannot cancel");
			}
		]
	])("still fails over when the failed reply's cancel() %s", async (_name, cancel) => {
		const failed = counted("{}", { cancel });
		const api = await make({
			upstreams: [
				{ name: "x", url: "http://x.test", backend: "vllm", api: "chat", models: ["m"] },
				{ name: "y", url: "http://y.test", backend: "vllm", api: "chat", models: ["m"] }
			],
			detect: false,
			// No readiness probes: they would read the reply that never ends.
			pool: { healthInterval: 0 },
			transport: fakeTransport((url) =>
				url.startsWith("http://x.test") ? new Response(failed.stream, { status: 500 }) : { body: SUMMARY }
			)
		});
		await expect(api.send(request)).resolves.toMatchObject({ status: 200 });
		expect(failed.cancels).toBe(1);
	});
});

describe("dropping a body", () => {
	/** A Node stream that stays open. */
	const idle = (options) => new Readable({ read() {}, ...options });

	it("destroys a Node stream, and keeps the error of destroying it to itself", async () => {
		// Destroying fails only when someone is listening, so a missing listener fails this row instead of ending the worker.
		let listeners;
		const stream = idle({
			destroy: (_error, done) => {
				listeners = stream.listenerCount("error");
				done(listeners > 0 ? new Error("cannot destroy") : null);
			}
		});
		// `once()` would add an `error` listener of its own.
		const closed = new Promise((resolve) => stream.on("close", resolve));
		await release(stream);
		await closed;
		expect(listeners).toBe(1);
		expect(stream.errored?.message).toBe("cannot destroy");
		expect(stream.destroyed).toBe(true);
	});

	it("leaves an ended, errored or destroyed Node stream alone", async () => {
		const ended = idle({ autoDestroy: false });
		ended.push(null);
		ended.resume();
		await once(ended, "end");
		const errored = idle({ autoDestroy: false });
		errored.on("error", () => {});
		errored.destroy(new Error("broken"));
		const destroyed = idle();
		destroyed.destroy();
		for (const stream of [ended, errored, destroyed]) {
			const destroy = vi.spyOn(stream, "destroy");
			await release(stream);
			expect(destroy).not.toHaveBeenCalled();
		}
	});

	it.each([
		["pipe() only", () => ({ pipe: () => {} })],
		["pipe() and destroy() but no on()", () => ({ pipe: () => {}, destroy: vi.fn() })]
	])("does not take an object with %s for a Node stream", async (_name, build) => {
		const source = { ...build(), cancel: vi.fn(async () => {}) };
		await release(source);
		expect(source.cancel).toHaveBeenCalledTimes(1);
		if (source.destroy) expect(source.destroy).not.toHaveBeenCalled();
	});

	it("does not wait, and drops a failure", async () => {
		const stuck = { [Symbol.asyncIterator]: () => ({ return: vi.fn(() => new Promise(() => {})) }) };
		const throws = {
			[Symbol.asyncIterator]: () => ({
				return() {
					throw new Error("cannot close");
				}
			})
		};
		expect(drop(stuck)).toBeUndefined();
		expect(drop(throws)).toBeUndefined();
		expect(drop(null)).toBeUndefined();
	});
});

describe("api.stream closed before it is read", () => {
	const node = () => new Readable({ read() {} });

	it.each([
		["converted", "c", CLAUDE],
		["passed through", "m", CHAT],
		["of event stream frames", "amazon.nova-pro-v1:0", CONVERSE]
	])("closes its source (%s)", async (_name, model, content) => {
		const pieces = await boot();
		const { state } = await pieces.api.request({ model, stream: true, ...messages });
		const body = counted(content);
		await pieces.api.stream(body.stream, state).return();
		expect(body.cancels).toBe(1);
		const source = node();
		await pieces.api.stream(source, state).return();
		expect(source.destroyed).toBe(true);
	});

	it("leaves a text source as it is", async () => {
		const pieces = await boot();
		const { state } = await pieces.api.request({ model: "m", stream: true, ...messages });
		await expect(pieces.api.stream(CHAT, state).return()).resolves.toMatchObject({ done: true });
	});
});

describe("a body with cancel() and no async iterator", () => {
	/** Such a body, as a runtime whose `ReadableStream` cannot be iterated hands out. */
	const plain = () => ({ getReader: () => {}, cancel: vi.fn(async () => {}) });
	/** A transport reply over such a body. */
	const reply = (status, body, text = "{}") => ({ ok: status < 300, status, headers: new Headers(), body, text: async () => text });

	it("is cancelled when the request fails over", async () => {
		const body = plain();
		const api = await make({
			upstreams: [
				{ name: "x", url: "http://x.test", backend: "vllm", api: "chat", models: ["m"] },
				{ name: "y", url: "http://y.test", backend: "vllm", api: "chat", models: ["m"] }
			],
			detect: false,
			pool: { healthInterval: 0 },
			transport: async (url) => (url.startsWith("http://x.test") ? reply(500, body) : reply(200, null, JSON.stringify(SUMMARY)))
		});
		await expect(api.send({ model: "m", ...messages })).resolves.toMatchObject({ status: 200 });
		expect(body.cancel).toHaveBeenCalledTimes(1);
	});

	it("is cancelled when the instruction retry of json_object fails too", async () => {
		const body = plain();
		const refusal = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "output_config.format: no" } });
		let calls = 0;
		const api = await make({
			front: "openai",
			upstreams: [{ name: "a", url: "http://a.test", backend: "anthropic" }],
			detect: false,
			transport: async () => reply(400, ++calls === 1 ? null : body, refusal)
		});
		const request = { model: "c", max_tokens: 16, ...messages, response_format: { type: "json_object" } };
		await expect(api.send(request)).resolves.toMatchObject({ status: 400 });
		expect(calls).toBe(2);
		expect(body.cancel).toHaveBeenCalledTimes(1);
	});

	it("is cancelled when the stream is closed before it is read", async () => {
		const body = plain();
		const reports = [];
		const api = await make({
			upstreams: UPSTREAMS,
			detect: false,
			transport: async () => reply(200, body)
		});
		const { stream } = await api.send({ model: "m", stream: true, ...messages }, { onUsage: (report) => reports.push(report) });
		await stream.return();
		await stream.return();
		await vi.waitFor(() => expect(reports).toHaveLength(1));
		expect(body.cancel).toHaveBeenCalledTimes(1);
	});

	it("is cancelled by release(), unless it is locked or errored", async () => {
		const open = plain();
		await release(open);
		expect(open.cancel).toHaveBeenCalledTimes(1);
		const locked = { ...plain(), locked: true };
		await release(locked);
		expect(locked.cancel).not.toHaveBeenCalled();
		const errored = new ReadableStream({ start: (controller) => controller.error(new Error("broken")) });
		const cancel = vi.fn(async () => {});
		Object.defineProperties(errored, { [Symbol.asyncIterator]: { value: undefined }, cancel: { value: cancel } });
		await release(errored);
		expect(cancel).not.toHaveBeenCalled();
		await expect(release({ cancel: () => Promise.reject(new Error("cannot cancel")) })).rejects.toThrow("cannot cancel");
	});
});

describe.each([
	[
		"never started",
		() => ({
			async *[Symbol.asyncIterator]() {
				yield "";
			}
		})
	],
	["without return()", () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true }) }) })]
])("a body with cancel() and an async iterator %s", (_name, iterable) => {
	const both = () => ({ ...iterable(), cancel: vi.fn(async () => {}) });

	it("is cancelled by release()", async () => {
		const body = both();
		await release(body);
		expect(body.cancel).toHaveBeenCalledTimes(1);
	});

	it("is cancelled when the request fails over", async () => {
		const body = both();
		const reply = (status, content, text) => ({
			ok: status < 300,
			status,
			headers: new Headers(),
			body: content,
			text: async () => text
		});
		const api = await make({
			upstreams: [
				{ name: "x", url: "http://x.test", backend: "vllm", api: "chat", models: ["m"] },
				{ name: "y", url: "http://y.test", backend: "vllm", api: "chat", models: ["m"] }
			],
			detect: false,
			pool: { healthInterval: 0 },
			transport: async (url) => (url.startsWith("http://x.test") ? reply(500, body, "{}") : reply(200, null, JSON.stringify(SUMMARY)))
		});
		await expect(api.send({ model: "m", ...messages })).resolves.toMatchObject({ status: 200 });
		expect(body.cancel).toHaveBeenCalledTimes(1);
	});
});
