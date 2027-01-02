/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/server/unread-stream.test.vitest.mjs
 *	@Date: 2027-01-01T16:23:31-08:00 (1798849411)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-01T16:23:31-08:00 (1798849411)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A stream closed before it was read, or after its first event, still closes what it was made over: one usage report and a
 * released pool slot, however many wrappers are stacked on it.
 */
import { once } from "node:events";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAll, collect, fakeTransport, make } from "../helpers/translator.mjs";
import { anthropicSse, openaiSse } from "../helpers/streams.mjs";
import { mockMcp } from "../helpers/mock-mcp.mjs";
import { create, run } from "../../src/lib/background.mjs";
import { closing, release } from "../../src/lib/source.mjs";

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
const WHOLE = [
	chunk({ role: "assistant", content: "" }),
	chunk({ content: "Hi" }),
	chunk({}, "stop"),
	{ ...chunk({}), choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } },
	"[DONE]"
];
const SUMMARY = {
	id: "c",
	object: "chat.completion",
	created: 1,
	model: "m",
	choices: [{ index: 0, message: { role: "assistant", content: "short" }, finish_reason: "stop" }],
	usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
};
const claudeEvents = [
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
];

const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
const vllm = { name: "a", url: "http://vllm.test", backend: "vllm", api: "chat", models: ["m"], settings: { topK: false } };
const claude = { name: "c", url: "http://claude.test", backend: "anthropic", models: ["c"] };

/** The upstreams: a summary for a request that does not stream, else a short answer in the protocol asked. */
const answer = (url, init) => {
	const body = JSON.parse(init.body);
	if (url.startsWith(claude.url)) return sse(anthropicSse(claudeEvents.map((data) => ({ data }))));
	return body.stream === true ? sse(openaiSse(WHOLE)) : { body: SUMMARY };
};

const executor = {
	type: /^web_search/,
	schema: () => ({ type: "object", properties: { query: { type: "string" } }, required: ["query"] }),
	description: "Search the web.",
	run: async () => ({ content: [] })
};

const long = "word ".repeat(400);
const conversation = [
	{ role: "user", content: `first ${long}` },
	{ type: "message", role: "assistant", content: [{ type: "output_text", text: `answer ${long}` }] },
	{ role: "user", content: "now" }
];
const compact = { input: conversation, context_management: [{ type: "compaction", compact_threshold: 10 }] };
const search = { tools: [{ type: "web_search" }] };
const replayed = {
	input: [
		{ type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "q" } },
		{ role: "user", content: "again" }
	]
};
const mcpTool = (server) => ({ tools: [{ type: "mcp", server_label: "docs", server_url: server.url, require_approval: "never" }] });
const messages = { messages: [{ role: "user", content: "hi" }] };

/** The stacks: what a request is made of, by the front it goes in on. */
const STACKS = {
	"a plain stream on the Anthropic front": { front: "anthropic", body: () => ({ max_tokens: 16, ...messages }) },
	"a plain stream on the OpenAI front": { front: "openai", body: () => messages },
	"server tools on the Anthropic front": {
		front: "anthropic",
		body: () => ({ max_tokens: 16, ...messages, tools: [{ type: "web_search_20250305", name: "web_search" }] })
	},
	"a fan-out of two": { front: "openai", model: "c", endpoints: 1, body: () => ({ ...messages, n: 2 }) },
	"a plain response": { wire: "responses", body: () => ({ input: "hi" }) },
	compaction: { wire: "responses", body: () => compact },
	"web search": { wire: "responses", body: () => ({ input: "hi", ...search }) },
	"replayed web search history": { wire: "responses", body: () => replayed },
	"an mcp tool": { wire: "responses", body: (mcp) => ({ input: "hi", ...mcpTool(mcp) }) },
	"compaction with web search": { wire: "responses", body: () => ({ ...compact, ...search }) },
	"compaction with an mcp tool": { wire: "responses", body: (mcp) => ({ ...compact, ...mcpTool(mcp) }) }
};

/**
 * A translator with both upstreams, collecting every usage report.
 * @param {object} [options] - `{ front, capture, handler, settings }`.
 * @returns {Promise<any>} Pieces.
 */
async function boot({ front = "openai", capture = false, handler = answer, ...config } = {}) {
	const mcp = await mockMcp();
	servers.push(mcp);
	const records = [];
	const api = await make({
		front,
		upstreams: [vllm, claude],
		detect: false,
		transport: fakeTransport(handler),
		serverTools: { executors: [executor], mcp: { hosts: ["127.0.0.1"] } },
		...(capture ? { capture: (record) => records.push(record) } : {}),
		...config
	});
	const reports = [];
	return {
		api,
		mcp,
		records,
		reports,
		onUsage: (report) => reports.push(report),
		inflight: () => api.endpoint.status().endpoints.map((entry) => entry.inflight)
	};
}

/** Wait for the one report and the released slots. */
async function settled(pieces) {
	await vi.waitFor(() => expect(pieces.reports).toHaveLength(1));
	await vi.waitFor(() => expect(pieces.inflight()).toEqual([0, 0]));
	expect(pieces.reports).toHaveLength(1);
}

describe.each([
	["off", false],
	["on", true]
])("capture %s", (_name, capture) => {
	describe.each(Object.entries(STACKS))("%s", (_stack, stack) => {
		/** Send the stack's request and give back the stream its client would read. */
		const open = async () => {
			const pieces = await boot({ front: stack.front, capture });
			const request = { model: stack.model ?? "m", stream: true, ...stack.body(pieces.mcp) };
			const options = { onUsage: pieces.onUsage };
			if (stack.wire !== "responses") return { pieces, stream: (await pieces.api.send(request, options)).stream };
			const { openai } = pieces.api.convert;
			const { body, state } = openai.responses.to.openai.chat.request(request);
			const reply = await pieces.api.send(body, { ...options, wire: "responses" });
			return { pieces, reply, stream: openai.chat.to.openai.responses.stream(reply.stream, state) };
		};

		it("is released when closed before anything is read", async () => {
			const { pieces, reply, stream } = await open();
			await (reply?.stream ?? stream)[Symbol.asyncIterator]().return();
			await settled(pieces);
		});

		it("is released when the converted stream is closed before anything is read", async () => {
			const { pieces, stream } = await open();
			await stream[Symbol.asyncIterator]().return();
			await settled(pieces);
		});

		it("is released when closed after one event", async () => {
			const { pieces, stream } = await open();
			for await (const event of stream) {
				expect(event).toBeDefined();
				break;
			}
			await settled(pieces);
		});
	});
});

describe.each([
	["compaction and capture", compact, true],
	["compaction and web search", { ...compact, ...search }, false]
])("through the server, with %s", (_name, extra, capture) => {
	const request = { model: "m", stream: true, ...extra };

	it("is released when the client leaves before the upstream answers", async () => {
		let called;
		const asked = new Promise((resolve) => (called = resolve));
		// The turn's reply is held until the server has dropped the request, so it arrives after the client left.
		const pieces = await boot({
			capture,
			settings: { pingInterval: 0 },
			handler: async (url, init) => {
				if (JSON.parse(init.body).stream === true) {
					called();
					await once(init.signal, "abort");
				}
				return answer(url, init);
			}
		});
		const server = await pieces.api.server.start({ port: 0, onUsage: pieces.onUsage });
		const controller = new AbortController();
		const reply = fetch(`${server.url}/v1/responses`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(request),
			signal: controller.signal
		});
		reply.catch(() => {});
		await asked;
		controller.abort();
		await settled(pieces);
	});

	it("is released when a client that never reads leaves", async () => {
		const pieces = await boot({ capture });
		const server = await pieces.api.server.start({ port: 0, onUsage: pieces.onUsage, bodyLimit: 64 * 1024 * 1024 });
		// `response.created` repeats the instructions: far more than the socket buffers, so the server waits for a reader.
		const call = http.request(`${server.url}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" } });
		call.on("error", () => {});
		call.end(JSON.stringify({ ...request, instructions: "x".repeat(16 * 1024 * 1024) }));
		const [response] = await once(call, "response");
		response.pause();
		await vi.waitFor(() => expect(response.readableLength).toBeGreaterThan(0), { timeout: 10000 });
		expect(pieces.reports).toHaveLength(0);
		call.destroy();
		await settled(pieces);
	});
});

describe("the other wrappers", () => {
	const source = () => {
		const iterator = { next: async () => ({ done: false, value: { data: {} } }), [Symbol.asyncIterator]: () => iterator };
		iterator.return = vi.fn(async () => ({ done: true }));
		return iterator;
	};

	it.each(["openai", "anthropic"])("closes what an unread %s keep-alive stream wraps", async (front) => {
		const { api } = await boot({ front });
		const events = source();
		await api.sse.ping(events).return();
		expect(events.return).toHaveBeenCalled();
	});

	it("does not wait for a pending read when a keep-alive stream is closed", async () => {
		const { api } = await boot();
		let reads = 0;
		const silent = (async function* () {
			reads++;
			await new Promise(() => {});
			yield 1;
		})();
		const pings = api.sse.ping(silent, { interval: 1 });
		await pings.next();
		await pings.return();
		expect(reads).toBe(1);
	});

	it("closes the stream of a background job cancelled while its request was out", async () => {
		const job = create("resp_1", true);
		const stream = source();
		await run(new Map(), job, {
			snapshot: (status) => ({ id: "resp_1", status }),
			sending: async () => {
				job.cancelled = true;
				return { status: 200, stream };
			},
			toResponse: async () => ({}),
			toEvents: (events) => events,
			save: async () => {}
		});
		expect(stream.return).toHaveBeenCalled();
	});
});

describe("what an unread stream still owes", () => {
	/** Send a Responses request and hand back its unread stream. */
	const open = async (pieces, extra) => {
		const { body } = pieces.api.convert.openai.responses.to.openai.chat.request({ model: "m", stream: true, ...extra });
		return (await pieces.api.send(body, { wire: "responses", onUsage: pieces.onUsage })).stream;
	};

	it("writes the capture record once", async () => {
		const pieces = await boot({ capture: true });
		const stream = await open(pieces, { input: "hi" });
		expect(pieces.records).toHaveLength(0);
		await stream.return();
		await stream.return();
		await settled(pieces);
		expect(pieces.records).toHaveLength(1);
		expect(pieces.records[0].response).toMatchObject({ status: 200, events: [] });
	});

	it("settles the report of a replay-only hosted tools stream", async () => {
		const pieces = await boot();
		const stream = await open(pieces, replayed);
		await stream.return();
		await settled(pieces);
	});

	it("ends the session of an mcp server once", async () => {
		const pieces = await boot();
		const mcp = await mockMcp({ session: "s1" });
		servers.push(mcp);
		const ended = () => mcp.requests.filter((request) => request.method === "DELETE");
		const stream = await open(pieces, { input: "hi", ...mcpTool(mcp) });
		expect(ended()).toHaveLength(0);
		await stream.return();
		await stream.return();
		await settled(pieces);
		expect(ended()).toHaveLength(1);
	});

	it("cancels a ReadableStream the converter was given, after one event", async () => {
		const { api } = await boot();
		const cancel = vi.fn();
		const upstream = new ReadableStream({
			start: (controller) => controller.enqueue(new TextEncoder().encode(openaiSse(WHOLE.slice(0, 2)))),
			cancel
		});
		const events = api.convert.openai.chat.to.openai.responses.stream(upstream, { model: "m" });
		await events.next();
		await events.return();
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("takes one iterator from a source that hands out a new one each time", async () => {
		const { api } = await boot();
		let opened = 0;
		const upstream = {
			[Symbol.asyncIterator]() {
				opened++;
				return (async function* () {
					yield { data: WHOLE[0] };
					yield { data: WHOLE[1] };
				})();
			}
		};
		const events = api.convert.openai.chat.to.openai.responses.stream(upstream, { model: "m" });
		await events.next();
		await events.return();
		expect(opened).toBe(1);
	});

	it.each([
		["that has already errored", () => new ReadableStream({ start: (controller) => controller.error(new Error("broken")) })],
		[
			"whose iterator cannot be had",
			() => ({
				[Symbol.asyncIterator]() {
					throw new Error("no iterator");
				}
			})
		]
	])("closes an unread conversion of a source %s", async (_name, build) => {
		const { api } = await boot();
		const events = api.convert.openai.chat.to.openai.responses.stream(build(), { model: "m" });
		await expect(events.return()).resolves.toMatchObject({ done: true });
		await expect(release(build())).resolves.toBeUndefined();
	});

	it("still passes on the failure to close a stream that was fine", async () => {
		const upstream = new ReadableStream({ cancel: () => Promise.reject(new Error("cannot cancel")) });
		await expect(release(upstream)).rejects.toThrow("cannot cancel");
	});
});

describe("closing", () => {
	const source = (close = async () => ({ done: true })) => {
		const iterator = { [Symbol.asyncIterator]: () => iterator, return: vi.fn(close) };
		return iterator;
	};
	const items = (list, error) =>
		(async function* () {
			yield* list;
			if (error) throw error;
		})();
	const never = () => new Promise(() => {});
	const rejects = () => Promise.reject(new Error("cannot close"));

	it("is its own iterator and closes a source its generator never read", async () => {
		const under = source();
		const abandoned = vi.fn();
		const wrapped = closing(items([1]), [under], abandoned);
		expect(wrapped[Symbol.asyncIterator]()).toBe(wrapped);
		await expect(wrapped.return("v")).resolves.toEqual({ done: true, value: "v" });
		expect(under.return).toHaveBeenCalledTimes(1);
		expect(abandoned).toHaveBeenCalledTimes(1);
		// Closing again is harmless, and the abandoned work is not repeated.
		await wrapped.return();
		expect(abandoned).toHaveBeenCalledTimes(1);
		await expect(wrapped.next()).resolves.toMatchObject({ done: true });
	});

	it("leaves a started generator to its own finally", async () => {
		const under = source();
		const abandoned = vi.fn();
		const wrapped = closing(items([1, 2]), [under], abandoned);
		await expect(wrapped.next()).resolves.toEqual({ done: false, value: 1 });
		await wrapped.return();
		expect(under.return).toHaveBeenCalledTimes(1);
		expect(abandoned).not.toHaveBeenCalled();
	});

	it.each([
		["rejects", rejects],
		["never resolves", never]
	])("ends on its own when a source's return() %s", async (_name, close) => {
		const under = source(close);
		await expect(collect(closing(items([1, 2]), [under]))).resolves.toEqual([1, 2]);
		expect(under.return).toHaveBeenCalled();
	});

	it("waits for the sources on return(), and passes their failure on", async () => {
		await expect(closing(items([1]), [source(rejects)]).return()).rejects.toThrow("cannot close");
	});

	it.each([
		["rejects", rejects],
		["never resolves", never]
	])("throws the stream's own error when a source's return() %s", async (_name, close) => {
		const wrapped = closing(items([], new Error("original")), [source(close)]);
		await expect(wrapped.next()).rejects.toThrow("original");
	});

	it("keeps an original error over a failure to close, on return() and throw()", async () => {
		// A generator whose own `finally` fails.
		const failing = (async function* () {
			try {
				yield 1;
			} finally {
				await Promise.reject(new Error("original"));
			}
		})();
		const returned = closing(failing, [source(rejects)]);
		await returned.next();
		await expect(returned.return()).rejects.toThrow("original");
		const thrown = closing(items([1]), [source(rejects)]);
		await expect(thrown.throw(new Error("mine"))).rejects.toThrow("mine");
	});

	it("closes on throw() when the generator ends, and not while it goes on", async () => {
		const handling = (after) =>
			(async function* () {
				try {
					yield 1;
				} catch {
					yield* after;
				}
			})();
		const under = source(rejects);
		const ended = closing(handling([]), [under]);
		await ended.next();
		await expect(ended.throw(new Error("x"))).resolves.toMatchObject({ done: true });
		expect(under.return).toHaveBeenCalled();
		const open = source();
		const going = closing(handling([2]), [open]);
		await going.next();
		await expect(going.throw(new Error("x"))).resolves.toEqual({ done: false, value: 2 });
		expect(open.return).not.toHaveBeenCalled();
	});

	it("is disposed by returning it", async () => {
		const under = source();
		await closing(items([1]), [under])[Symbol.asyncDispose]();
		expect(under.return).toHaveBeenCalledTimes(1);
	});

	it("counts a generator thrown into before it started as started", async () => {
		const abandoned = vi.fn();
		const wrapped = closing(items([1]), [], abandoned);
		await expect(wrapped.throw(new Error("x"))).rejects.toThrow("x");
		await wrapped.return();
		expect(abandoned).toHaveBeenCalledTimes(1);
	});

	it.each([
		["next", (wrapped) => wrapped.next()],
		["return", (wrapped) => wrapped.next().then(() => wrapped.return())],
		["throw", (wrapped) => wrapped.throw(new Error("original"))]
	])("closes the sources after an error from %s()", async (name, act) => {
		const under = source();
		// `next` fails at the first read, `return` in the generator's own `finally`, `throw` with what is thrown in.
		const generator = (async function* () {
			if (name === "next") throw new Error("original");
			try {
				yield 1;
			} finally {
				if (name === "return") await Promise.reject(new Error("original"));
			}
		})();
		await expect(act(closing(generator, [under]))).rejects.toThrow("original");
		expect(under.return).toHaveBeenCalledTimes(1);
	});

	it("cancels an unlocked ReadableStream and leaves a locked one or a string alone", async () => {
		const cancel = vi.fn();
		await release(new ReadableStream({ cancel }));
		expect(cancel).toHaveBeenCalledTimes(1);
		const held = new ReadableStream({ cancel });
		held.getReader();
		await release(held);
		await release("data: x");
		await release(undefined);
		expect(cancel).toHaveBeenCalledTimes(1);
	});
});
