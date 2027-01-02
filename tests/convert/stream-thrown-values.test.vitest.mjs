/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/convert/stream-thrown-values.test.vitest.mjs
 *	@Date: 2027-01-01T15:53:38-08:00 (1798847618)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-01T15:53:38-08:00 (1798847618)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A source that throws something other than an Error (or an Error without a message) ends every stream converter with one error event,
 * and a Responses stream or background response fails with the same wording.
 */
import { afterEach, describe, expect, it } from "vitest";
import { stream as chatToMessages } from "../../src/api/convert/openai/chat/to/anthropic/messages/stream.mjs";
import { stream as messagesToChat } from "../../src/api/convert/anthropic/messages/to/openai/chat/stream.mjs";
import { stream as ollamaToChat } from "../../src/api/convert/ollama/chat/to/openai/chat/stream.mjs";
import { stream as geminiToChat } from "../../src/api/convert/google/gemini/to/openai/chat/stream.mjs";
import { stream as bedrockToChat } from "../../src/api/convert/bedrock/converse/to/openai/chat/stream.mjs";
import { stream as cohereToChat } from "../../src/api/convert/cohere/chat/to/openai/chat/stream.mjs";
import { stream as responsesToChat } from "../../src/api/convert/openai/responses/to/openai/chat/stream.mjs";
import { stream as chatToResponses } from "../../src/api/convert/openai/chat/to/openai/responses/stream.mjs";
import { create, run } from "../../src/lib/background.mjs";
import { events } from "../../src/lib/eventstream.mjs";
import { failureOf } from "../../src/lib/responses.mjs";
import { TranslatorError, anthropicToOpenAIType, anthropicTypeToStatus, thrown } from "../../src/lib/errors.mjs";
import { event } from "../helpers/eventstream.mjs";
import { closeAll, collect, make } from "../helpers/translator.mjs";

afterEach(closeAll);

const FALLBACK = "Upstream stream failed";

// [name, thrown value, message the client gets, the value's own type]
const values = [
	["null", null, FALLBACK],
	["undefined", undefined, FALLBACK],
	["a string", "socket closed", "socket closed"],
	["an empty string", "", FALLBACK],
	["a number", 42, FALLBACK],
	["an object without a message", { reason: "gone" }, FALLBACK],
	["an object with an object message", { message: { reason: "gone" } }, FALLBACK],
	["an object with a null-prototype message", { message: Object.create(null) }, FALLBACK],
	[
		"an object that throws when read",
		{
			get message() {
				throw new Error("no");
			},
			get code() {
				throw new Error("no");
			}
		},
		FALLBACK
	],
	["an Error with an empty message", new Error(""), FALLBACK],
	["an Error", new Error("boom"), "boom"],
	["an Error with a type", Object.assign(new Error("slow down"), { type: "rate_limit_error" }), "slow down", "rate_limit_error"],
	["a TranslatorError", new TranslatorError("too many", { status: 429 }), "too many", "rate_limit_error"]
];

/** A source that yields one valid message and then throws `value`. */
async function* failing(first, value) {
	yield first;
	throw value;
}

const plain = (message, type) => [{ data: { error: { message, type: type ?? "api_error", param: null, code: null } } }, { data: "[DONE]" }];
const messagesError = (message, type) => [{ event: "error", data: { type: "error", error: { type, message } } }];

/** A Responses failure keeps a TranslatorError's code. */
const codeOf = (value) => (value instanceof TranslatorError ? value.code : "server_error");

// [name, convert, first message, the events a failure ends with]
const converters = [
	[
		"Chat Completions to Messages",
		chatToMessages,
		{ id: "c", model: "m", choices: [{ index: 0, delta: { content: "hi" } }] },
		// Only a TranslatorError's type is a Messages error type.
		(message, type, value) => messagesError(message, value instanceof TranslatorError ? type : "api_error")
	],
	[
		"Messages to Chat Completions",
		messagesToChat,
		{ type: "message_start", message: { id: "msg_1", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } },
		(message, type = "api_error") => [
			{ data: { error: { message, type: anthropicToOpenAIType(type), param: null, code: anthropicTypeToStatus(type) } } },
			{ data: "[DONE]" }
		]
	],
	["Ollama to Chat Completions", ollamaToChat, '{"model":"m","message":{"role":"assistant","content":"hi"},"done":false}\n', plain],
	["Gemini to Chat Completions", geminiToChat, 'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n', plain],
	["Bedrock Converse to Chat Completions", bedrockToChat, { event: "messageStart", data: { role: "assistant" } }, plain],
	[
		"Cohere to Chat Completions",
		cohereToChat,
		{ event: "message-start", data: { type: "message-start", delta: { message: { role: "assistant" } } } },
		plain
	],
	[
		"Responses to Chat Completions",
		responsesToChat,
		{ event: "response.output_text.delta", data: { type: "response.output_text.delta", output_index: 0, delta: "hi" } },
		// The Responses conversion always answers with a server_error.
		(message) => plain(message, "server_error")
	],
	[
		"Bedrock event stream to messages",
		(source) => events(source, "converse"),
		event("messageStart", { role: "assistant" }),
		(message, type = "api_error") => messagesError(message, type)
	],
	[
		"Chat Completions to Responses",
		(source) => chatToResponses(source, { model: "m", echo: {} }),
		{ id: "c", model: "m", choices: [{ index: 0, delta: { content: "hi" } }] },
		(message, _type, value) => [
			{
				event: "response.failed",
				data: expect.objectContaining({
					response: expect.objectContaining({ status: "failed", error: { code: codeOf(value), message } })
				})
			}
		]
	]
];

describe.each(converters)("%s", (_name, convert, first, ending) => {
	it.each(values)("the source throws %s", async (_label, value, message, type) => {
		const out = await collect(convert(failing(first, value)));
		const expected = ending(message, type, value);
		expect(out.slice(-expected.length)).toEqual(expected);
		expect(out.length).toBeGreaterThan(expected.length);
		expect(out.filter((entry) => ["error", "response.failed"].includes(entry.event) || entry.data?.error)).toHaveLength(1);
	});
});

describe("thrown", () => {
	it("takes a string type and message from any value", () => {
		expect(thrown({ type: "overloaded_error", message: "busy" })).toEqual({ type: "overloaded_error", message: "busy" });
		expect(thrown({ type: 7, message: 7 })).toEqual({ type: "api_error", message: FALLBACK });
		expect(thrown(Symbol("x"))).toEqual({ type: "api_error", message: FALLBACK });
	});

	it("keeps an empty string type", () => {
		expect(thrown({ type: "", message: "m" })).toEqual({ type: "", message: "m" });
	});

	it("does not throw when reading the value does", () => {
		const hostile = {
			get message() {
				throw new Error("no");
			},
			get type() {
				throw new Error("no");
			}
		};
		expect(thrown(hostile)).toEqual({ type: "api_error", message: FALLBACK });
	});
});

// [name, the `error` an upstream sent in band, the failure a response carries]
const inBand = [
	["a code and a message", { code: "x", message: "m" }, { code: "x", message: "m" }],
	["an empty message", { message: "" }, { code: "server_error", message: FALLBACK }],
	["an object message", { message: { reason: "gone" } }, { code: "server_error", message: FALLBACK }],
	["a string", "overloaded", { code: "server_error", message: "overloaded" }]
];

describe("a failed response", () => {
	it.each(inBand)("Responses stream: an in-band error with %s", async (_label, error, failure) => {
		const out = await collect(chatToResponses([{ data: { error } }], { model: "m", echo: {} }));
		expect(out.at(-1).event).toBe("response.failed");
		expect(out.at(-1).data.response.error).toEqual(failure);
	});

	/** Run a background response whose upstream is `sending`; resolves to the response it saved last. */
	const background = async (sending) => {
		const saved = [];
		await run(new Map(), create("resp_1", false), {
			snapshot: (status, extra = {}) => ({ id: "resp_1", status, output: [], ...extra }),
			sending,
			toResponse: async (body) => body,
			toEvents: (source) => source,
			save: async (response) => void saved.push(response)
		});
		return saved.at(-1);
	};

	it.each(inBand)("background: an upstream error reply with %s", async (_label, error, failure) => {
		const response = await background(async () => ({ status: 500, body: { error } }));
		expect(response).toMatchObject({ status: "failed", error: failure });
	});

	it.each(values)("background: sending throws %s", async (_label, value, message) => {
		const response = await background(() => Promise.reject(value));
		expect(response).toMatchObject({ status: "failed", error: { code: codeOf(value), message } });
	});

	it("takes the fallback code when reading the code throws", () => {
		const hostile = {
			message: "m",
			get code() {
				throw new Error("no");
			}
		};
		expect(failureOf(hostile)).toEqual({ code: "server_error", message: "m" });
	});
});

describe("send with an upstream stream that errors", () => {
	const request = { model: "m", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] };

	/** A transport whose stream sends `text` and then errors with `value`. */
	const transport = (text, value) => async () => {
		let sent = false;
		const body = new ReadableStream({
			pull(controller) {
				if (sent) return controller.error(value);
				sent = true;
				controller.enqueue(new TextEncoder().encode(text));
			}
		});
		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	};

	it.each(values)("Messages front: %s", async (_label, value, message, type) => {
		const api = await make({
			upstreams: [{ url: "http://a.test", backend: "vllm" }],
			transport: transport('data: {"id":"c","model":"m","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n', value),
			detect: false
		});
		const out = await collect((await api.send(request)).stream);
		expect(out[0].event).toBe("message_start");
		expect(out.filter((entry) => entry.event === "error")).toHaveLength(1);
		expect(out.at(-1).data.error).toEqual({ type: value instanceof TranslatorError ? type : "api_error", message });
	});

	it.each(values)("Chat Completions front: %s", async (_label, value, message, type = "api_error") => {
		const start = { type: "message_start", message: { id: "msg_1", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } };
		const api = await make({
			front: "openai",
			upstreams: [{ url: "http://a.test", backend: "anthropic" }],
			transport: transport(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`, value),
			detect: false
		});
		const out = await collect((await api.send(request)).stream);
		expect(out.filter((entry) => entry.data?.error)).toHaveLength(1);
		expect(out.at(-2).data.error).toMatchObject({ message, type: anthropicToOpenAIType(type) });
		expect(out.at(-1).data).toBe("[DONE]");
	});
});
