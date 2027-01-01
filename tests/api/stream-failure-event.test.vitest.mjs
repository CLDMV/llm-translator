/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/api/stream-failure-event.test.vitest.mjs
 *	@Date: 2027-01-01T15:21:44-08:00 (1798845704)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-01T15:25:36-08:00 (1798845936)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The `error` event with `kind: "stream"`: an upstream failure after a stream has started, whichever way it shows up,
 * exactly once, and never for a client that went away.
 */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeAll, collect, fakeTransport, make } from "../helpers/translator.mjs";
import { meter } from "../../src/lib/usage.mjs";

const scratch = path.resolve("tmp/stream-failure-event-test");
const apps = [];

beforeEach(() => {
	mkdirSync(scratch, { recursive: true });
});

afterEach(async () => {
	while (apps.length > 0) await apps.pop().close();
	await closeAll();
	rmSync(scratch, { recursive: true, force: true });
});

const END = "the stream ended without its end marker";
const CUT = "Upstream stream ended before completion";

const vllm = { name: "a", url: "http://vllm.test", backend: "vllm", models: ["m"], settings: { topK: false } };
const claude = { name: "c", url: "http://claude.test", backend: "anthropic", models: ["m"] };

const ask = { model: "m", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };

const openai = (delta, finish = null) => ({
	id: "chatcmpl-1",
	object: "chat.completion.chunk",
	created: 1,
	model: "m",
	choices: [{ index: 0, delta, finish_reason: finish }]
});
const openaiText = (frames) => frames.map((f) => `data: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`).join("");
const anthropicText = (events) => events.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join("");

const openaiStart = [openai({ role: "assistant", content: "" }), openai({ content: "Hi" })];
const openaiEnd = [openai({}, "stop"), { ...openai({}), choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }, "[DONE]"];
const anthropicStart = [
	{
		type: "message_start",
		message: {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "m",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 7, output_tokens: 1 }
		}
	},
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }
];
const anthropicEnd = [
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
	{ type: "message_stop" }
];
const anthropicError = (message) => ({ type: "error", error: { type: "overloaded_error", message } });

/**
 * A streaming upstream reply: `text`, then a normal end, a broken socket (`broken`) or silence until the request is aborted (`signal`).
 */
const upstream = (text, options = {}) => {
	const { broken, signal } = options;
	let sent = false;
	const body = new ReadableStream({
		pull(controller) {
			if (!sent) {
				sent = true;
				controller.enqueue(new TextEncoder().encode(text));
			} else if (broken !== undefined) controller.error(new Error(broken));
			else if ("thrown" in options) controller.error(options.thrown);
			else if (!signal) controller.close();
			else {
				return new Promise((resolve) => {
					const stop = () => {
						controller.error(new DOMException("aborted", "AbortError"));
						resolve();
					};
					if (signal.aborted) stop();
					else signal.addEventListener("abort", stop, { once: true });
				});
			}
		}
	});
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};

/** A translator over one endpoint, with the `error` events it emits. */
async function setup(endpoint, reply, config = {}) {
	const api = await make({ upstreams: [endpoint], transport: fakeTransport(reply), detect: false, ...config });
	const errors = [];
	api.events.on("error", (event) => errors.push(event));
	return { api, errors };
}

const event = (reason, name) => ({
	type: "error",
	kind: "stream",
	level: "error",
	message: `Upstream ${name} failed after the stream started: ${reason}`,
	time: expect.any(Number),
	endpoint: name,
	model: "m",
	reason
});

const failedReport = { complete: false, reason: "error", stream: true };

/**
 * Every front and upstream pairing, with the reply text of each failure and the reason it is reported with.
 */
const pairs = [
	{
		title: "Anthropic front, converted from Chat Completions",
		front: "anthropic",
		endpoint: vllm,
		error: openaiText([...openaiStart, { error: { message: "engine died" } }]),
		early: openaiText(openaiStart),
		earlyReason: CUT,
		whole: openaiText([...openaiStart, ...openaiEnd]),
		start: openaiText(openaiStart)
	},
	{
		title: "Anthropic front, native pass-through",
		front: "anthropic",
		endpoint: claude,
		error: anthropicText([...anthropicStart, anthropicError("engine died")]),
		early: anthropicText(anthropicStart),
		earlyReason: END,
		whole: anthropicText([...anthropicStart, ...anthropicEnd]),
		start: anthropicText(anthropicStart)
	},
	{
		title: "OpenAI front, pass-through",
		front: "openai",
		endpoint: vllm,
		error: openaiText([...openaiStart, { error: { message: "engine died" } }]),
		early: openaiText(openaiStart),
		earlyReason: END,
		whole: openaiText([...openaiStart, ...openaiEnd]),
		start: openaiText(openaiStart)
	},
	{
		title: "OpenAI front, converted from Messages",
		front: "openai",
		endpoint: claude,
		error: anthropicText([...anthropicStart, anthropicError("engine died")]),
		early: anthropicText(anthropicStart),
		earlyReason: CUT,
		whole: anthropicText([...anthropicStart, ...anthropicEnd]),
		start: anthropicText(anthropicStart)
	}
];

const isError = (item) => item.data?.type === "error" || Boolean(item.data?.error);

describe.each(pairs)("$title", (pair) => {
	const run = async (reply, options = {}) => {
		const { api, errors } = await setup(pair.endpoint, reply);
		const sent = await api.send(ask, { front: pair.front, ...options });
		return { errors, sent };
	};

	it("reports an in-band error once, with the report unchanged", async () => {
		const { errors, sent } = await run(() => upstream(pair.error));
		const items = await collect(sent.stream);
		expect(items.some(isError)).toBe(true);
		expect(errors).toEqual([event("engine died", pair.endpoint.name)]);
		expect(await sent.usage).toMatchObject({ ...failedReport, upstream: pair.endpoint.name, model: "m" });
	});

	it("reports a stream that ends early", async () => {
		const { errors, sent } = await run(() => upstream(pair.early));
		await collect(sent.stream);
		expect(errors).toEqual([event(pair.earlyReason, pair.endpoint.name)]);
		expect(await sent.usage).toMatchObject(failedReport);
	});

	it("reports a broken socket", async () => {
		const { errors, sent } = await run(() => upstream(pair.start, { broken: "socket hang up" }));
		// A converter turns the break into an in-band error; a pass-through stream throws it.
		await collect(sent.stream).catch((cause) => expect(cause.message).toBe("socket hang up"));
		expect(errors).toEqual([event("socket hang up", pair.endpoint.name)]);
		expect(await sent.usage).toMatchObject(failedReport);
	});

	it("reports the error to a consumer that stops reading right after it", async () => {
		const { errors, sent } = await run(() => upstream(pair.error));
		for await (const item of sent.stream) if (isError(item)) break;
		expect(errors).toEqual([event("engine died", pair.endpoint.name)]);
		expect(await sent.usage).toMatchObject({ complete: false });
	});

	it("says nothing for a normal stream", async () => {
		const { errors, sent } = await run(() => upstream(pair.whole));
		await collect(sent.stream);
		expect(errors).toEqual([]);
		expect(await sent.usage).toMatchObject({ complete: true, reason: "done" });
	});

	it("says nothing when the caller aborts", async () => {
		const controller = new AbortController();
		const { errors, sent } = await run((url, init) => upstream(pair.start, { signal: init.signal }), { signal: controller.signal });
		const iterator = sent.stream[Symbol.asyncIterator]();
		await iterator.next();
		controller.abort();
		try {
			while (!(await iterator.next()).done);
		} catch (cause) {
			expect(cause.name).toBe("AbortError");
		}
		expect(errors).toEqual([]);
		expect((await sent.usage).complete).toBe(false);
	});

	it("says nothing when the consumer breaks off, even if it reads again", async () => {
		const { errors, sent } = await run(() => upstream(pair.early));
		const iterator = sent.stream[Symbol.asyncIterator]();
		await iterator.next();
		await iterator.return();
		await iterator.next();
		expect(errors).toEqual([]);
		expect(await sent.usage).toMatchObject({ reason: "aborted" });
	});

	it("says nothing when the consumer throws into the stream", async () => {
		const { errors, sent } = await run(() => upstream(pair.early));
		const iterator = sent.stream[Symbol.asyncIterator]();
		await iterator.next();
		await iterator.throw(new Error("consumer gave up")).catch((cause) => expect(cause.message).toBe("consumer gave up"));
		expect(errors).toEqual([]);
		expect(await sent.usage).toMatchObject({ reason: "error" });
	});
});

describe("the reason", () => {
	it("is trimmed and cut to 500 characters", async () => {
		const long = `  ${"x".repeat(600)}  `;
		const { api, errors } = await setup(claude, () => upstream(anthropicText([...anthropicStart, anthropicError(long)])));
		await collect((await api.send(ask)).stream);
		expect(errors).toEqual([event("x".repeat(500), "c")]);
	});

	it("is the text of an error that is only a string", async () => {
		const { api, errors } = await setup(vllm, () => upstream(openaiText([...openaiStart, { error: "out of memory" }])));
		await collect((await api.send(ask, { front: "openai" })).stream);
		expect(errors).toEqual([event("out of memory", "a")]);
	});
});

describe("a failure without a usable message", () => {
	const NONE = "the upstream gave no reason";

	it.each([
		["an error object with only a code", { error: { code: 500 } }],
		["an error that is only true", { error: true }],
		["an error with an empty message", { error: { message: "" } }],
		["an error with a blank message", { error: { message: "   " } }]
	])("says so for %s", async (_, chunk) => {
		const { api, errors } = await setup(vllm, () => upstream(openaiText([...openaiStart, chunk])));
		await collect((await api.send(ask, { front: "openai" })).stream);
		expect(errors).toEqual([event(NONE, "a")]);
	});

	it.each([
		["null", null],
		["undefined", undefined],
		["a plain object", {}],
		["an Error with an empty message", new Error("")]
	])("says so for a source that throws %s", async (_, thrown) => {
		const { api, errors } = await setup(vllm, () => upstream(openaiText(openaiStart), { thrown }));
		const sent = await api.send(ask, { front: "openai" });
		await expect(collect(sent.stream)).rejects.toBe(thrown);
		expect(errors).toEqual([event(NONE, "a")]);
	});
});

describe("the meter", () => {
	it("needs no failure callback", async () => {
		const m = meter({ front: "openai" }, undefined, () => {});
		await collect(m.track((async function* () {})()));
		expect(await m.usage).toMatchObject({ reason: "error" });
	});
});

describe("where it goes", () => {
	it("is emitted once for a fanned-out request whose first branch fails", async () => {
		let calls = 0;
		const { api, errors } = await setup(claude, (url, init) =>
			calls++ === 0
				? upstream(anthropicText([...anthropicStart, anthropicError("engine died")]))
				: upstream(anthropicText(anthropicStart), { signal: init.signal })
		);
		const sent = await api.send({ ...ask, n: 3 }, { front: "openai" });
		const items = await collect(sent.stream);
		expect(items.filter(isError)).toHaveLength(1);
		expect(calls).toBe(3);
		expect(errors).toEqual([event("engine died", "c")]);
		expect(await sent.usage).toMatchObject(failedReport);
	});

	it("writes one line to the log file", async () => {
		const file = path.join(scratch, "events.log");
		const { api } = await setup(claude, () => upstream(anthropicText(anthropicStart)), { logs: file });
		await collect((await api.send(ask)).stream);
		const lines = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((line) => line.level === "error");
		expect(lines).toEqual([{ ...event(END, "c"), time: expect.any(Number) }]);
	});

	it("reaches the server's request logger", async () => {
		const { api } = await setup(claude, () => upstream(anthropicText([...anthropicStart, anthropicError("engine died")])));
		const lines = [];
		const app = Fastify({ logger: { level: "debug", stream: { write: (line) => lines.push(JSON.parse(line)) } } });
		apps.push(app);
		await app.register(api.server.plugin);
		const reply = await app.inject({ method: "POST", url: "/v1/messages", payload: ask });
		expect(reply.body).toContain("event: error");
		const logged = lines.filter((line) => line.event?.type === "error");
		expect(logged).toHaveLength(1);
		expect(logged[0]).toMatchObject({ level: 50, event: event("engine died", "c") });
		expect(logged[0].reqId).toBeDefined();
	});
});
