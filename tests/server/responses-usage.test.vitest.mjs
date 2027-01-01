/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/server/responses-usage.test.vitest.mjs
 *	@Date: 2027-01-01T15:57:46-08:00 (1798847866)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-01T15:57:46-08:00 (1798847866)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Streamed Responses requests deliver their usage report once and release their pool slot, however the stream ends.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAll, fakeTransport, make } from "../helpers/translator.mjs";
import { openaiSse } from "../helpers/streams.mjs";
import { mockMcp } from "../helpers/mock-mcp.mjs";
import { meter } from "../../src/lib/usage.mjs";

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
const usageChunk = { ...chunk({}), choices: [], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } };
const START = [chunk({ role: "assistant", content: "" }), chunk({ content: "Hi" })];
const WHOLE = [...START, chunk({}, "stop"), usageChunk, "[DONE]"];
const FAILED = [...START, { error: { message: "boom", type: "server_error" } }, "[DONE]"];
const TOKENS = { input_tokens: 7, output_tokens: 2, reported: true };
const NONE = { input_tokens: null, output_tokens: null, reported: false };

const sse = (frames) => new Response(openaiSse(frames), { status: 200, headers: { "content-type": "text/event-stream" } });

/** A reply that sends `frames` and then stays silent until the request is aborted. */
const held = (frames, signal) =>
	new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(openaiSse(frames)));
				signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
			}
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } }
	);

const vllm = { name: "a", url: "http://vllm.test", backend: "vllm", api: "chat", models: ["m"], settings: { topK: false } };

/**
 * A translator with one upstream answered by `handler`, collecting every usage report.
 * @param {(url: string, init: any) => any} handler - Transport handler.
 * @param {object} [config] - Extra translator config.
 * @returns {Promise<{api: any, reports: any[], onUsage: (report: any) => void, inflight: () => number}>} Pieces.
 */
async function boot(handler, config = {}) {
	const api = await make({ front: "openai", upstreams: [vllm], detect: false, transport: fakeTransport(handler), ...config });
	const reports = [];
	return {
		api,
		reports,
		onUsage: (report) => reports.push(report),
		inflight: () => api.endpoint.status().endpoints[0].inflight
	};
}

/** Start the server of a booted translator. */
const serve = async (pieces, options = {}) => {
	const server = await pieces.api.server.start({ port: 0, onUsage: pieces.onUsage, ...options });
	return `${server.url}/v1/responses`;
};

const post = (url, body, signal) =>
	fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
const ask = { model: "m", input: "hi", stream: true };

/**
 * Wait for the one report and the released slot, and check both.
 * @param {any} pieces - Booted translator.
 * @param {object} expected - Fields the report must have.
 * @returns {Promise<void>}
 */
async function settled(pieces, expected) {
	await vi.waitFor(() => expect(pieces.reports).toHaveLength(1));
	expect(pieces.reports[0]).toMatchObject(expected);
	await vi.waitFor(() => expect(pieces.inflight()).toBe(0));
	expect(pieces.reports).toHaveLength(1);
}

const done = { reason: "done", complete: true, ...TOKENS };
const errored = { reason: "error", complete: false, ...NONE };

describe("streamed /v1/responses", () => {
	it("reports a normal stream as done", async () => {
		const pieces = await boot(() => sse(WHOLE));
		const text = await (await post(await serve(pieces), ask)).text();
		expect(text).toContain("event: response.completed");
		await settled(pieces, done);
	});

	it("reports a response that is not stored as done", async () => {
		const pieces = await boot(() => sse(WHOLE));
		await (await post(await serve(pieces), { ...ask, store: false })).text();
		await settled(pieces, done);
	});

	it("keeps a stored response and reports it", async () => {
		const pieces = await boot(() => sse(WHOLE));
		const url = await serve(pieces);
		const text = await (await post(url, { ...ask, store: true })).text();
		const id = /"id":"(resp_[^"]+)"/.exec(text)[1];
		await settled(pieces, done);
		expect(await (await fetch(`${url}/${id}`)).json()).toMatchObject({ status: "completed", usage: { input_tokens: 7 } });
	});

	it("reports an in-band error as error", async () => {
		const pieces = await boot(() => sse(FAILED));
		const text = await (await post(await serve(pieces), ask)).text();
		expect(text).toContain("event: response.failed");
		await settled(pieces, errored);
	});

	it("reports a stream that ends without its end marker as error", async () => {
		const pieces = await boot(() => sse(START));
		const text = await (await post(await serve(pieces), ask)).text();
		expect(text).toContain("event: response.failed");
		await settled(pieces, errored);
	});

	it("reports a client that leaves mid-stream as aborted", async () => {
		const pieces = await boot((_url, init) => held(START, init.signal));
		const controller = new AbortController();
		const reply = await post(await serve(pieces), ask, controller.signal);
		const reader = reply.body.getReader();
		await reader.read();
		expect(pieces.inflight()).toBe(1);
		controller.abort();
		await settled(pieces, { reason: "aborted", complete: false });
	});

	it("reports a background response that is streamed as done", async () => {
		const pieces = await boot(() => sse(WHOLE));
		const text = await (await post(await serve(pieces), { ...ask, background: true })).text();
		expect(text).toContain("event: response.completed");
		await settled(pieces, done);
	});

	it("reports a native hosted tools stream as done", async () => {
		const completed = {
			id: "resp_up",
			object: "response",
			created_at: 5,
			status: "completed",
			model: "m",
			output: [],
			usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 }
		};
		const events = [
			{ type: "response.created", sequence_number: 0, response: { ...completed, status: "in_progress", usage: null } },
			{ type: "response.completed", sequence_number: 1, response: completed }
		];
		const pieces = await boot(
			() =>
				new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
					status: 200,
					headers: { "content-type": "text/event-stream" }
				}),
			{
				upstreams: [{ name: "a", url: "http://up.test", backend: "compatible", api: "responses", models: ["m"] }],
				settings: { hostedTools: "native" }
			}
		);
		const text = await (await post(await serve(pieces), { ...ask, tools: [{ type: "web_search" }] })).text();
		expect(text).toContain('"id":"resp_up"');
		await settled(pieces, done);
	});

	it("counts the tokens in the metrics", async () => {
		const pieces = await boot(() => sse(WHOLE));
		const url = await serve(pieces, { metrics: true });
		await (await post(url, ask)).text();
		await settled(pieces, done);
		await vi.waitFor(async () => {
			const text = await (await fetch(url.replace("/v1/responses", "/metrics"))).text();
			expect(text).toContain('llm_translator_tokens_total{driver="vllm",type="input"} 7');
			expect(text).toContain('llm_translator_tokens_total{driver="vllm",type="output"} 2');
		});
	});
});

describe("a send stream the consumer stops reading", () => {
	const body = { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] };

	/** Read a send stream until `stop` says so, then leave. */
	const leave = async (pieces, stop) => {
		const reply = await pieces.api.send(body, { onUsage: pieces.onUsage });
		for await (const { data } of reply.stream) if (stop(data)) break;
	};

	it("is done once the end marker was read", async () => {
		const pieces = await boot(() => sse(WHOLE));
		await leave(pieces, (data) => data === "[DONE]");
		await settled(pieces, { reason: "done", complete: true });
	});

	it("is an error once a failure was read", async () => {
		const pieces = await boot(() => sse(FAILED));
		await leave(pieces, (data) => Boolean(data?.error));
		await settled(pieces, { reason: "error", complete: false });
	});

	it("is aborted before either", async () => {
		const pieces = await boot(() => sse(WHOLE));
		await leave(pieces, () => true);
		await settled(pieces, { reason: "aborted", complete: false });
	});

	it("is an error when a failure came before the end marker that was read", async () => {
		const tracked = meter({ front: "openai" }, undefined, () => {});
		const events = tracked.track(
			(async function* () {
				yield { data: { error: { message: "boom" } } };
				yield { data: "[DONE]" };
				yield { data: {} };
			})()
		);
		await events.next();
		await events.next();
		await events.return();
		await expect(tracked.usage).resolves.toMatchObject({ reason: "error", complete: false });
	});
});

describe("a Responses conversion closed after its first message", () => {
	const manage = [{ type: "compaction", compact_threshold: 10 }];
	const long = "word ".repeat(400);
	const conversation = [
		{ role: "user", content: `first ${long}` },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: `answer ${long}` }] },
		{ role: "user", content: "now" }
	];
	const summary = {
		id: "c",
		object: "chat.completion",
		created: 1,
		model: "m",
		choices: [{ index: 0, message: { role: "assistant", content: "short" }, finish_reason: "stop" }],
		usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 }
	};

	/** Convert and send a Responses request, read one converted event and close. */
	const first = async (pieces, request) => {
		const { openai } = pieces.api.convert;
		const { body, state } = openai.responses.to.openai.chat.request(request);
		const reply = await pieces.api.send(body, { wire: "responses", onUsage: pieces.onUsage });
		const events = openai.chat.to.openai.responses.stream(reply.stream, state);
		await events.next();
		await events.return();
	};

	it("closes a plain stream", async () => {
		const pieces = await boot(() => sse(WHOLE));
		await first(pieces, ask);
		await settled(pieces, { reason: "aborted" });
	});

	it("closes the turn behind a compaction item", async () => {
		const pieces = await boot((_url, init) => (JSON.parse(init.body).stream === true ? sse(WHOLE) : { body: summary }));
		await first(pieces, { model: "m", input: conversation, context_management: manage, stream: true });
		await settled(pieces, { reason: "aborted" });
	});

	it("closes the first round behind the items of an mcp tool", async () => {
		const mcp = await mockMcp();
		servers.push(mcp);
		const pieces = await boot(() => sse(WHOLE), {
			serverTools: { executors: [], mcp: { hosts: ["127.0.0.1"] } }
		});
		await first(pieces, { ...ask, tools: [{ type: "mcp", server_label: "docs", server_url: mcp.url, require_approval: "never" }] });
		await settled(pieces, { reason: "aborted" });
	});
});
