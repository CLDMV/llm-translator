/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/openai-sdk.mjs
 *	@Date: 2026-12-06T21:55:52-08:00 (1796622952)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-06T23:27:27-08:00 (1796628447)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Drives the translator's OpenAI front with the official `openai` SDK: models, chat, streaming with usage, tool calls
 * (plain and streamed, with a follow-up turn), a vLLM extension field, an unknown field, a length cut-off and error replies. Every
 * check prints one line, and the exit code is the number of failed checks.
 *
 * The SDK is not a dependency of this repo. Install it in a scratch folder and point `OPENAI_SDK` at it:
 *
 *   npm --prefix tmp/e2e/sdk install openai@latest
 *   OPENAI_SDK=tmp/e2e/sdk BASE_URL=http://127.0.0.1:8787/v1 MODEL=<served model> node tools/e2e/openai-sdk.mjs
 *
 * With `UPSTREAM_LOG` set to the `log-proxy.mjs` log between the translator and the upstream, the field checks also read what reached
 * the upstream.
 *
 * Environment: `OPENAI_SDK` (folder with `node_modules/openai`), `BASE_URL` (default `http://127.0.0.1:8787/v1`), `MODEL` (required),
 * `API_KEY` (the translator's client key, default `test`), `MAX_TOKENS` (default 1024), `UPSTREAM_LOG`.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const sdk = path.resolve(process.env.OPENAI_SDK ?? ".");
const { default: OpenAI } = await import(pathToFileURL(createRequire(path.join(sdk, "noop.js")).resolve("openai")).href);
const model = process.env.MODEL;
if (!model) {
	console.error("MODEL is required");
	process.exit(2);
}
const maxTokens = Number(process.env.MAX_TOKENS ?? 1024);
const client = new OpenAI({
	baseURL: process.env.BASE_URL ?? "http://127.0.0.1:8787/v1",
	apiKey: process.env.API_KEY ?? "test",
	maxRetries: 0
});

const results = [];

/**
 * Run one named check; it passes unless it throws. The returned value is printed as the check's note.
 * @param {string} name - Check name.
 * @param {() => Promise<any>} run - The check.
 * @returns {Promise<void>}
 */
async function check(name, run) {
	const started = Date.now();
	try {
		const note = await run();
		results.push({ name, ok: true });
		console.log(`PASS ${name} (${Date.now() - started} ms)${note ? ` ${JSON.stringify(note)}` : ""}`);
	} catch (error) {
		results.push({ name, ok: false });
		console.log(`FAIL ${name} (${Date.now() - started} ms) ${error?.stack ?? error}`);
	}
}

/**
 * Throw when a condition does not hold.
 * @param {any} condition - Condition.
 * @param {string} message - Failure message.
 * @returns {void}
 */
function assert(condition, message) {
	if (!condition) throw new Error(message);
}

/**
 * Upstream request bodies logged by `log-proxy.mjs` since a given line.
 * @param {number} from - First line to read.
 * @returns {{url: string, body: any}[]} Requests, oldest first.
 */
function upstream(from) {
	const file = process.env.UPSTREAM_LOG;
	if (!file || !fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.slice(from)
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.dir === "req" && entry.method === "POST")
		.map((entry) => {
			let body = null;
			try {
				body = JSON.parse(entry.body);
			} catch {
				// Not JSON; leave it null.
			}
			return { url: entry.url, body };
		});
}

/**
 * Number of lines in the upstream log, so a check can read only its own requests.
 * @returns {number} Line count.
 */
function mark() {
	const file = process.env.UPSTREAM_LOG;
	return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
}

const weather = {
	type: "function",
	function: {
		name: "get_weather",
		description: "Current weather for a city.",
		parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }
	}
};
const ask = [{ role: "user", content: "What is the weather in Paris right now? Use the get_weather tool." }];

await check("models.list lists the model", async () => {
	const ids = [];
	for await (const entry of client.models.list()) ids.push(entry.id);
	assert(ids.includes(model), `model ${model} not in ${JSON.stringify(ids)}`);
	return { ids };
});

await check("chat, non-streaming", async () => {
	const reply = await client.chat.completions.create({
		model,
		max_tokens: maxTokens,
		messages: [{ role: "user", content: "Reply with the single word: pong" }]
	});
	const choice = reply.choices[0];
	assert(reply.object === "chat.completion", `object ${reply.object}`);
	assert(typeof choice.message.content === "string" && choice.message.content.length > 0, "empty content");
	assert(choice.finish_reason === "stop", `finish_reason ${choice.finish_reason}`);
	assert(reply.usage?.prompt_tokens > 0 && reply.usage?.completion_tokens > 0, `usage ${JSON.stringify(reply.usage)}`);
	return {
		content: choice.message.content.slice(0, 80),
		usage: reply.usage,
		reasoning: Object.keys(choice.message).filter((key) => /reason/.test(key))
	};
});

await check("chat, streaming with include_usage", async () => {
	const stream = await client.chat.completions.create({
		model,
		max_tokens: maxTokens,
		stream: true,
		stream_options: { include_usage: true },
		messages: [{ role: "user", content: "Count from 1 to 5, separated by spaces." }]
	});
	let text = "";
	let finish = null;
	let usage = null;
	let chunks = 0;
	const fields = new Set();
	for await (const chunk of stream) {
		chunks++;
		assert(chunk.object === "chat.completion.chunk", `object ${chunk.object}`);
		if (chunk.usage) usage = chunk.usage;
		for (const choice of chunk.choices) {
			for (const key of Object.keys(choice.delta ?? {})) fields.add(key);
			text += choice.delta?.content ?? "";
			finish = choice.finish_reason ?? finish;
		}
	}
	assert(text.length > 0, "no text streamed");
	assert(finish === "stop", `finish_reason ${finish}`);
	assert(usage?.completion_tokens > 0, `usage ${JSON.stringify(usage)}`);
	return { chunks, text: text.slice(0, 80), usage, deltaFields: [...fields] };
});

let call = null;
await check("tool call, non-streaming", async () => {
	const reply = await client.chat.completions.create({
		model,
		max_tokens: maxTokens,
		tools: [weather],
		tool_choice: "auto",
		messages: ask
	});
	const choice = reply.choices[0];
	assert(choice.finish_reason === "tool_calls", `finish_reason ${choice.finish_reason}`);
	call = choice.message.tool_calls?.[0];
	assert(call?.type === "function" && call.function.name === "get_weather", `tool_calls ${JSON.stringify(choice.message.tool_calls)}`);
	assert(typeof call.id === "string" && call.id.length > 0, "no call id");
	const args = JSON.parse(call.function.arguments);
	assert(typeof args.city === "string", `arguments ${call.function.arguments}`);
	return { arguments: args, calls: choice.message.tool_calls.length };
});

await check("tool result, follow-up turn", async () => {
	assert(call, "no tool call from the previous check");
	const reply = await client.chat.completions.create({
		model,
		max_tokens: maxTokens,
		tools: [weather],
		messages: [
			...ask,
			{ role: "assistant", content: null, tool_calls: [call] },
			{ role: "tool", tool_call_id: call.id, content: JSON.stringify({ city: "Paris", temperature_c: 18, sky: "cloudy" }) }
		]
	});
	const choice = reply.choices[0];
	assert(choice.finish_reason === "stop", `finish_reason ${choice.finish_reason}`);
	assert(/18/.test(choice.message.content ?? ""), `answer does not use the tool result: ${choice.message.content}`);
	return { content: choice.message.content.slice(0, 120) };
});

await check("tool call, streaming", async () => {
	const stream = await client.chat.completions.create({
		model,
		max_tokens: maxTokens,
		stream: true,
		stream_options: { include_usage: true },
		tools: [weather],
		messages: ask
	});
	const calls = new Map();
	let finish = null;
	for await (const chunk of stream) {
		for (const choice of chunk.choices) {
			finish = choice.finish_reason ?? finish;
			for (const part of choice.delta?.tool_calls ?? []) {
				const entry = calls.get(part.index) ?? { id: "", name: "", arguments: "" };
				entry.id += part.id ?? "";
				entry.name += part.function?.name ?? "";
				entry.arguments += part.function?.arguments ?? "";
				calls.set(part.index, entry);
			}
		}
	}
	assert(finish === "tool_calls", `finish_reason ${finish}`);
	const first = calls.get(0);
	assert(first?.name === "get_weather" && first.id, `calls ${JSON.stringify([...calls.values()])}`);
	return { arguments: JSON.parse(first.arguments), calls: calls.size };
});

await check("length cut-off", async () => {
	const reply = await client.chat.completions.create({
		model,
		max_tokens: 8,
		messages: [{ role: "user", content: "Write a long story about a lighthouse keeper." }]
	});
	assert(reply.choices[0].finish_reason === "length", `finish_reason ${reply.choices[0].finish_reason}`);
	assert(reply.usage?.completion_tokens <= 8, `completion_tokens ${reply.usage?.completion_tokens}`);
});

await check("vLLM extension field reaches the upstream", async () => {
	const from = mark();
	const reply = await client.chat.completions.create({
		model,
		max_tokens: maxTokens,
		top_k: 1,
		repetition_penalty: 1.05,
		messages: [{ role: "user", content: "Reply with the single word: ok" }]
	});
	assert(reply.choices[0].message.content, "empty content");
	const sent = upstream(from).find((entry) => /chat\/completions/.test(entry.url));
	if (!process.env.UPSTREAM_LOG) return { upstream: "not checked (no UPSTREAM_LOG)" };
	assert(sent, "no upstream chat request logged");
	assert(sent.body.top_k === 1 && sent.body.repetition_penalty === 1.05, `upstream body ${JSON.stringify(Object.keys(sent.body))}`);
	return { upstreamFields: Object.keys(sent.body) };
});

await check("unknown field is filtered", async () => {
	const from = mark();
	const reply = await client.chat.completions.create({
		model,
		max_tokens: maxTokens,
		not_a_real_field: { injected: true },
		messages: [{ role: "user", content: "Reply with the single word: ok" }]
	});
	assert(reply.choices[0].message.content, "empty content");
	if (!process.env.UPSTREAM_LOG) return { upstream: "not checked (no UPSTREAM_LOG)" };
	const sent = upstream(from).find((entry) => /chat\/completions/.test(entry.url));
	assert(sent, "no upstream chat request logged");
	assert(!("not_a_real_field" in sent.body), "not_a_real_field reached the upstream");
	return { upstreamFields: Object.keys(sent.body) };
});

/**
 * Expect a call to fail with an `APIError` and return its status and body fields.
 * @param {() => Promise<any>} run - The call.
 * @returns {Promise<{status: number, type: any, code: any, message: any}>} Error details.
 */
async function failure(run) {
	try {
		await run();
	} catch (error) {
		assert(error instanceof OpenAI.APIError, `not an APIError: ${error}`);
		return { status: error.status, type: error.type, code: error.code, message: String(error.message).slice(0, 120) };
	}
	throw new Error("the call succeeded");
}

await check("unknown model goes to the only served model", async () => {
	// With one upstream that serves exactly one model, an unknown name is sent to that model and the client still sees its own name
	// (docs/drivers.md, routing). A 404 model_not_found needs an upstream that serves several models.
	const from = mark();
	const reply = await client.chat.completions.create({
		model: "no-such-model",
		max_tokens: maxTokens,
		messages: [{ role: "user", content: "Reply with the single word: ok" }]
	});
	assert(reply.model === "no-such-model", `reply model ${reply.model}`);
	if (!process.env.UPSTREAM_LOG) return { upstream: "not checked (no UPSTREAM_LOG)" };
	const sent = upstream(from).find((entry) => /chat\/completions/.test(entry.url));
	assert(sent?.body.model === model, `upstream model ${sent?.body.model}`);
	return { upstreamModel: sent.body.model };
});

await check("invalid body is the upstream's 400", async () => {
	const error = await failure(() => client.chat.completions.create({ model, max_tokens: 16, messages: "not a list" }));
	assert(error.status === 400, `status ${error.status}`);
	assert(typeof error.message === "string" && error.message.length > 0, "no error message");
	// The type is the upstream's own (vLLM sends "Bad Request"); it is reported, not asserted.
	return error;
});

const failed = results.filter((entry) => !entry.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed);
