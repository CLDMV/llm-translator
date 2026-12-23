/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/fake-vllm.mjs
 *	@Date: 2026-10-26T06:00:29-07:00 (1793019629)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T23:30:19-08:00 (1798011019)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A scripted vLLM-like upstream for debugging the harness and the translator without a model. It answers the
 * startup probes, replays Read/Write tool calls for the Claude Code scenarios and otherwise says hello.
 *
 * For the interactive session (`interactive.mjs`) it also follows the tags of `interactive-script.mjs`: a prompt that starts with `[t03]` gets
 * that tag's tool calls one round per request and then its final answer, optionally streamed slowly. A conversation-summary request (what
 * `/compact` and auto-compaction send) is answered with a summary. Every answer ends with a usage chunk whose `prompt_tokens` is the
 * request's size divided by `FAKE_BYTES_PER_TOKEN`, so the client's context grows with the real request and compaction triggers naturally.
 * What happens to each request is appended to `logs/fake.jsonl` (`close` records show a client that went away mid-answer).
 *
 * Environment: `FAKE_PORT` (default 8102), `FAKE_DELAY_MS` (delay before every chat answer, used to reproduce the stream
 * watchdog), `FAKE_BYTES_PER_TOKEN` (default 4), `FAKE_FAULT` (comma list of faults used to prove the interactive checks can fail:
 * `500@<tag>` answers the first request (with tools) of a tag with HTTP 500 and `500@<tag>=<n>` the first n (other faults without `=` apply to every request), `nosummary` fails every summary request,
 * `stall@<tag>` sends the first chunk and then nothing, `tokenize` fails `/tokenize` with 500, `serialize` answers one chat request at a time, `holdopen` keeps a stream open for 3 s after its end marker, `notool@<tag>` answers a tag without its tool calls), `FAKE_WORK` (project folder for the tool calls, default `E2E_DIR/cc-work`), `FAKE_REASONING` (`<chunks>:<ms>`: a thinking model, reasoning streams before the content of slow answers), `FAKE_VERSION` (the version `/version`
 * reports, default 0.32.0; a development version such as `0.1.dev21830` makes the translator convert to Chat Completions, as it does for the
 * GPU vLLM the real runs use), `E2E_DIR` (see paths.mjs).
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { work as defaultWork, logs } from "./paths.mjs";
import { plans } from "./interactive-script.mjs";

const port = Number(process.env.FAKE_PORT ?? 8102);
// FAKE_WORK: the project folder the tool calls point at, when the harness that drives this fake runs somewhere else (behind a relay).
const work = process.env.FAKE_WORK ?? defaultWork;
const model = "qwen3-1.7b";
const bytesPerToken = Number(process.env.FAKE_BYTES_PER_TOKEN ?? 4);
const faults = String(process.env.FAKE_FAULT ?? "")
	.split(",")
	.filter(Boolean)
	.map((fault) => {
		const [kind, rest = ""] = fault.split("@");
		const [tag, count = "1"] = rest.split("=");
		return { kind, tag, left: rest ? Number(count) : Infinity };
	});
let counter = 0;
const logFile = path.join(logs, "fake.jsonl");
fs.mkdirSync(logs, { recursive: true });

/**
 * Append one record to the fake's own log.
 * @param {object} entry - Record.
 * @returns {void}
 */
const record = (entry) => fs.appendFileSync(logFile, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);

let chain = Promise.resolve();
/**
 * Run a handler after every earlier one finished (the `serialize` fault).
 * @param {() => Promise<any>} run - Handler.
 * @returns {Promise<any>} Its result.
 */
const queued = (run) => {
	const next = chain.then(run, run);
	chain = next.catch(() => {});
	return next;
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Write a list of Chat Completions chunks as an SSE reply, optionally pausing between chunks. Stops when the client goes away.
 * @param {http.ServerResponse} res - Response.
 * @param {(object|string)[]} chunks - Chunk objects or the literal `[DONE]`.
 * @param {number} [pause] - Milliseconds between chunks.
 * @returns {Promise<void>}
 */
async function sse(res, chunks, pause = 0) {
	if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream" });
	for (const chunk of chunks) {
		if (res.destroyed) return;
		res.write(`data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`);
		if (pause) await wait(pause);
	}
	// FAKE_FAULT=holdopen: the end marker is out but the connection stays open for a while, as a server that lingers after [DONE].
	if (faults.some((fault) => fault.kind === "holdopen")) await wait(3000);
	res.end();
}

/**
 * One streamed chunk.
 * @param {object} delta - Choice delta.
 * @param {string|null} [finish] - Finish reason.
 * @returns {object} Chunk.
 */
const chunk = (delta, finish = null) => ({
	id: "chatcmpl-fake",
	object: "chat.completion.chunk",
	model,
	choices: [{ index: 0, delta, finish_reason: finish }]
});

/**
 * The closing usage chunk: prompt tokens follow the size of the request.
 * @param {number} bytes - Request body size.
 * @param {number} output - Characters answered.
 * @returns {object} Usage chunk.
 */
const usage = (bytes, output) => {
	const prompt = Math.ceil(bytes / bytesPerToken);
	const completion = Math.max(1, Math.ceil(output / 4));
	return {
		id: "chatcmpl-fake",
		object: "chat.completion.chunk",
		model,
		choices: [],
		usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
	};
};

/**
 * The absolute form of a path in a tool argument.
 * @param {object} args - Tool arguments.
 * @returns {object} Arguments with `file_path` made absolute.
 */
const absolute = (args) => (args.file_path ? { ...args, file_path: path.resolve(work, args.file_path) } : args);

/**
 * Answer with tool calls (several in one answer when parallel).
 * @param {http.ServerResponse} res - Response.
 * @param {{name: string, args: object}[]} calls - Calls.
 * @param {number} bytes - Request body size.
 * @returns {Promise<void>}
 */
async function call(res, calls, bytes) {
	const chunks = [chunk({ role: "assistant", content: "" }), chunk({ reasoning: `I should use ${calls[0].name}.` })];
	calls.forEach(({ name, args }, index) => {
		chunks.push(
			chunk({ tool_calls: [{ index, id: `chatcmpl-tool-${name}-${++counter}`, type: "function", function: { name, arguments: "" } }] })
		);
		chunks.push(chunk({ tool_calls: [{ index, function: { arguments: JSON.stringify(args) } }] }));
	});
	chunks.push(chunk({}, "tool_calls"), usage(bytes, 80), "[DONE]");
	await sse(res, chunks);
}

/**
 * Answer with text, optionally as a slow stream.
 * @param {http.ServerResponse} res - Response.
 * @param {string|{slow: {chunks: number, ms: number, text?: string}}} answer - Text, or a slow stream.
 * @param {number} bytes - Request body size.
 * @returns {Promise<void>}
 */
async function say(res, answer, bytes) {
	const slow = typeof answer === "object" ? answer.slow : null;
	let headWritten = false;
	const parts = slow
		? Array.from({ length: slow.chunks }, (_, at) =>
				slow.text ? (at === 0 ? slow.text : " ") : `Paragraph ${at + 1} of the essay on tea. `
			)
		: [answer];
	// FAKE_REASONING=<chunks>:<ms> (a thinking model): reasoning streams first, with the pause per chunk on slow answers, then the content.
	const [thinkChunks, thinkMs] = String(process.env.FAKE_REASONING ?? "")
		.split(":")
		.map(Number);
	const thinking = thinkChunks
		? Array.from({ length: slow ? thinkChunks : 1 }, (_, at) => chunk({ reasoning: `Thinking about the answer, part ${at + 1}. ` }))
		: [];
	if (slow && thinking.length) {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: "" }))}\n\n`);
		for (const piece of thinking) {
			if (res.destroyed) return;
			res.write(`data: ${JSON.stringify(piece)}\n\n`);
			await wait(thinkMs || 0);
		}
		thinking.length = 0;
		headWritten = true;
	}
	const chunks = [
		...(headWritten ? [] : [chunk({ role: "assistant", content: "" })]),
		...thinking,
		...parts.map((content) => chunk({ content })),
		chunk({}, "stop"),
		usage(bytes, parts.join("").length),
		"[DONE]"
	];
	await sse(res, chunks, slow?.ms ?? 0);
}

/**
 * Text of one Chat Completions message.
 * @param {any} message - Message.
 * @returns {string} Its text.
 */
const textOf = (message) => (typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? ""));

http
	.createServer((req, res) => {
		const parts = [];
		req.on("data", (part) => parts.push(part));
		req.on("end", () =>
			faults.some((fault) => fault.kind === "serialize") && req.url?.startsWith("/v1/chat")
				? queued(() => handle(req, res, parts))
				: handle(req, res, parts)
		);
	})
	.listen(port, "127.0.0.1");

/**
 * Answer one request.
 * @param {http.IncomingMessage} req - Request.
 * @param {http.ServerResponse} res - Response.
 * @param {Buffer[]} parts - Request body parts.
 * @returns {Promise<void>}
 */
async function handle(req, res, parts) {
	const json = (body, status = 200) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};
	if (req.url === "/version") return json({ version: process.env.FAKE_VERSION ?? "0.32.0" });
	if (req.url === "/v1/models") {
		return json({ object: "list", data: [{ id: model, object: "model", owned_by: "vllm", max_model_len: 32768 }] });
	}
	if (req.url === "/tokenize" && faults.some((fault) => fault.kind === "tokenize")) {
		return json({ error: { message: "injected fault for /tokenize", type: "InternalServerError", code: 500 } }, 500);
	}
	if (req.url === "/tokenize") {
		return json({ error: { message: "System message must be at the beginning.", type: "BadRequestError", code: 400 } }, 400);
	}
	if (process.env.FAKE_DELAY_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_DELAY_MS)));
	const raw = Buffer.concat(parts);
	const body = JSON.parse(raw.toString() || "{}");
	const messages = body.messages ?? [];
	const tools = (body.tools ?? []).map((tool) => tool.function.name);
	const id = ++counter;
	res.on("close", () => record({ event: "close", id, finished: res.writableFinished }));

	// The tag of the current prompt: the last user message that carries one. Tool results (role "tool") never count.
	const tagOf = (message) => message.role === "user" && textOf(message).match(/\[(t\d+|g\d+|f\d+|sub-[a-z])\]/)?.[1];
	let at = messages.length - 1;
	while (at >= 0 && !tagOf(messages[at])) at -= 1;
	const tag = at >= 0 ? tagOf(messages[at]) : null;
	const rounds = tag ? messages.slice(at + 1).filter((message) => message.role === "assistant" && message.tool_calls?.length).length : 0;
	const lastText = textOf(messages.filter((message) => message.role === "user").at(-1));
	const summary = /detailed summary of the conversation|summary of the conversation so far/i.test(lastText);
	record({ event: "request", id, tag, rounds, summary, tools: tools.length, bytes: raw.length });

	for (const fault of faults) {
		const hit =
			(fault.kind === "nosummary" && summary) ||
			(["500", "stall", "notool"].includes(fault.kind) && fault.tag === tag && rounds === 0 && !summary && tools.length > 0);
		if (!hit || fault.left <= 0) continue;
		fault.left -= 1;
		record({ event: "fault", id, kind: fault.kind, tag });
		if (fault.kind === "stall") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: "" }))}\n\n`);
			return;
		}
		// notool@<tag>: the model "does not do it": the final answer with no tool call.
		if (fault.kind === "notool") return say(res, plans[tag]?.final ?? "OK", raw.length);
		return json({ error: { message: `injected fault for ${tag ?? "summary"}`, type: "InternalServerError", code: 500 } }, 500);
	}

	if (summary) {
		// Bare names, no brackets: a bracketed tag in the summary would be taken for the tag of the current prompt.
		const seen = [...new Set(JSON.stringify(messages).match(/\[(?:t|g|f)\d+\]/g) ?? [])].map((name) => name.slice(1, -1)).join(" ");
		const text = `<analysis>The user ran a scripted session.</analysis>\n<summary>\n1. Primary Request and Intent: scripted file edits and questions (${seen}).\n2. Files: src/counter.mjs start value changed from 0 to 10; greeting.txt created.\n3. Pending Tasks: none.\n</summary>`;
		return say(res, text, raw.length);
	}
	const plan = tag ? plans[tag] : null;
	if (plan) {
		const step = plan.steps[rounds];
		const named = (wanted) => (Array.isArray(wanted) ? wanted : [wanted]).find((name) => tools.includes(name));
		if (step?.tools || step?.tool) {
			const wanted = (step.tools ?? [step]).map((one) => ({ name: named(one.tool), args: absolute(one.args) }));
			if (wanted.every((one) => one.name)) return call(res, wanted, raw.length);
		}
		if (step?.agents) {
			const name = named(["Agent", "Task"]);
			if (name) {
				const agents = step.agents.map((agent) => ({ name, args: { ...agent, subagent_type: "general-purpose" } }));
				return call(res, agents, raw.length);
			}
		}
		return say(res, plan.final, raw.length);
	}
	const user = JSON.stringify(messages.filter((message) => message.role === "user").at(-1) ?? "");
	const lastTool = messages.findLastIndex((message) => message.role === "tool");
	const lastUser = messages.findLastIndex((message) => message.role === "user" && !JSON.stringify(message).includes("system-reminder"));
	if (lastTool > lastUser) {
		const content = messages[lastTool].content;
		const said = typeof content === "string" ? content : JSON.stringify(content);
		return sse(res, [
			chunk({ role: "assistant", content: "" }),
			chunk({ reasoning: "Reading the tool output." }),
			chunk({ content: `TOOL SAID: ${said.slice(0, 400)}` }),
			chunk({}, "stop"),
			usage(raw.length, 100),
			"[DONE]"
		]);
	}
	if (tools.includes("Read") && user.includes("sample.pdf"))
		return call(res, [{ name: "Read", args: { file_path: `${work}/sample.pdf` } }], raw.length);
	if (tools.includes("Read") && user.includes("notes.txt"))
		return call(res, [{ name: "Read", args: { file_path: `${work}/notes.txt` } }], raw.length);
	if (tools.includes("Write") && user.includes("hello.txt")) {
		return call(res, [{ name: "Write", args: { file_path: `${work}/hello.txt`, content: "hi" } }], raw.length);
	}
	sse(res, [
		chunk({ role: "assistant", content: "" }),
		chunk({ content: "Hello from the fake." }),
		chunk({}, "stop"),
		usage(raw.length, 20),
		"[DONE]"
	]);
}
