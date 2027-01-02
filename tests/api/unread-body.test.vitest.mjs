/**
 * @fileoverview Closing a stream cancels the upstream's response body, also when nothing has read from it: exactly once, with one usage
 * report and a released pool slot.
 */
import { once } from "node:events";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAll, collect, fakeTransport, make } from "../helpers/translator.mjs";
import { anthropicSse, openaiSse } from "../helpers/streams.mjs";
import { event as frame } from "../helpers/eventstream.mjs";
import { mockMcp } from "../helpers/mock-mcp.mjs";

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
