/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/interactive-lib.mjs
 *	@Date: 2026-12-22T00:00:00-08:00 (1797926400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T00:00:00-08:00 (1797926400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Helpers for `interactive.mjs`: a tmux wrapper, incremental readers for the JSONL logs the session writes (Claude Code hook
 * events, the `log-proxy.mjs` logs), request bookkeeping (in flight, streaming overlap) and the debug-log patterns that mean trouble.
 */
import fs from "node:fs";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

/**
 * Wait for a time.
 * @param {number} ms - Milliseconds.
 * @returns {Promise<void>}
 */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll until a test returns something truthy; give up with an error after the deadline.
 * @param {() => any} test - Test, may throw to abort the wait.
 * @param {number} ms - Deadline in milliseconds.
 * @param {string} what - What is waited for (named in the error).
 * @param {number} [every] - Poll interval in milliseconds.
 * @returns {Promise<any>} The truthy value.
 */
export async function until(test, ms, what, every = 250) {
	const end = Date.now() + ms;
	for (;;) {
		const value = await test();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}`);
		await sleep(every);
	}
}

/** A detached tmux session on its own socket, so it never touches the user's tmux server. */
export class Tmux {
	/**
	 * @param {string} socket - Socket name (`tmux -L`).
	 * @param {Record<string, string>} [env] - The only environment tmux and the programs in it start with.
	 */
	constructor(socket, env = {}) {
		this.socket = socket;
		this.env = env;
	}

	/**
	 * Run one tmux command.
	 * @param {...string} args - Arguments.
	 * @returns {import("node:child_process").SpawnSyncReturns<string>} Result.
	 */
	run(...args) {
		// -f /dev/null: no user configuration is read; -u: UTF-8 whatever the locale says.
		return spawnSync("tmux", ["-u", "-f", "/dev/null", "-L", this.socket, ...args], { encoding: "utf8", env: this.env });
	}

	/**
	 * Start the detached session running a shell command.
	 * @param {string} command - Shell command.
	 * @param {string} cwd - Working directory.
	 * @returns {void}
	 */
	start(command, cwd) {
		const result = this.run("new-session", "-d", "-s", "main", "-x", "200", "-y", "50", "-c", cwd, command);
		if (result.status !== 0) throw new Error(`tmux new-session failed: ${result.stderr}`);
	}

	/** @returns {boolean} Whether the session (and so the program in it) still exists. */
	alive() {
		return this.run("has-session", "-t", "main").status === 0;
	}

	/** @returns {string} The screen, with scrollback. */
	capture() {
		return this.run("capture-pane", "-p", "-t", "main", "-S", "-300").stdout ?? "";
	}

	/**
	 * Type text literally.
	 * @param {string} text - Text.
	 * @returns {void}
	 */
	type(text) {
		this.run("send-keys", "-t", "main", "-l", text);
	}

	/**
	 * Press a named key (`Enter`, `Escape`).
	 * @param {string} name - tmux key name.
	 * @returns {void}
	 */
	key(name) {
		this.run("send-keys", "-t", "main", name);
	}

	/** Stop the tmux server of this socket. */
	kill() {
		this.run("kill-server");
	}
}

/** Reads a growing JSONL file incrementally, mapping every line (return `null` to drop it). */
export class Feed {
	/**
	 * @param {string} file - File path (may not exist yet).
	 * @param {(line: string) => any} parse - Line to item, or null.
	 */
	constructor(file, parse) {
		this.file = file;
		this.parse = parse;
		this.offset = 0;
		this.rest = "";
		/** @type {any[]} */
		this.items = [];
	}

	/**
	 * Read what was appended since the last call.
	 * @returns {number} Number of new items.
	 */
	poll() {
		let size;
		try {
			size = fs.statSync(this.file).size;
		} catch {
			return 0;
		}
		if (size < this.offset) {
			this.offset = 0;
			this.rest = "";
		}
		if (size === this.offset) return 0;
		const handle = fs.openSync(this.file, "r");
		const buffer = Buffer.alloc(size - this.offset);
		fs.readSync(handle, buffer, 0, buffer.length, this.offset);
		fs.closeSync(handle);
		this.offset = size;
		const lines = (this.rest + buffer.toString()).split("\n");
		this.rest = lines.pop() ?? "";
		let added = 0;
		for (const line of lines) {
			if (!line) continue;
			let item = null;
			try {
				item = this.parse(line);
			} catch {
				// A line that does not parse is dropped; the logs are written by processes that can be killed mid-line.
			}
			if (item) {
				this.items.push(item);
				added += 1;
			}
		}
		return added;
	}
}

/**
 * Parse a hook log line: the hook command writes `<epoch ms> <event JSON>`.
 * @param {string} line - Line.
 * @returns {object} The event with `ms`.
 */
export function parseHook(line) {
	const at = line.indexOf(" ");
	return { ms: Number(line.slice(0, at)), ...JSON.parse(line.slice(at + 1)) };
}

const TAG = /\[(t\d+|g\d+|f\d+|sub-[a-z])\]/g;

/**
 * @param {unknown} value - Parsed JSON.
 * @returns {unknown} The same value with object keys in sorted order, so equal arguments compare equal.
 */
function sorted(value) {
	if (Array.isArray(value)) return value.map(sorted);
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, sorted(value[key])])
		);
	return value;
}

/**
 * Tool-call arguments in one canonical text (parsed and key-sorted JSON; an empty text is `{}`).
 * @param {string} text - Arguments as streamed or given.
 * @returns {string} Canonical form (the raw text when it is not JSON).
 */
const canonical = (text) => {
	const raw = String(text ?? "").trim();
	if (!raw) return "{}";
	try {
		return JSON.stringify(sorted(JSON.parse(raw)));
	} catch {
		return raw;
	}
};

/**
 * The events of a response body: the `data:` lines of a stream, or the one JSON document of a plain answer.
 * @param {string} body - Response body.
 * @returns {object[]} Parsed events.
 */
function eventsOf(body) {
	const text = String(body ?? "").trimStart();
	if (text.startsWith("{")) {
		try {
			return [JSON.parse(text)];
		} catch {
			return [];
		}
	}
	const found = [];
	for (const line of text.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const data = line.slice(5).trim();
		if (!data || data === "[DONE]") continue;
		try {
			found.push(JSON.parse(data));
		} catch {
			// a data line that is not JSON
		}
	}
	return found;
}

/**
 * The tool calls an answer carries, whichever API it is in (chat completions `tool_calls`, or Anthropic `tool_use` blocks).
 * @param {string} body - Response body (a stream or a plain answer).
 * @returns {{name: string, args: string}[]} Calls in the order they were made.
 */
export function toolCallsIn(body) {
	const calls = new Map();
	const add = (key, name, args) => {
		const one = calls.get(key) ?? { name: "", args: "" };
		if (name) one.name = name;
		if (args) one.args += args;
		calls.set(key, one);
	};
	for (const event of eventsOf(body)) {
		for (const [at, choice] of (event.choices ?? []).entries()) {
			for (const call of [...(choice.delta?.tool_calls ?? []), ...(choice.message?.tool_calls ?? [])])
				add(`o${at}:${call.index ?? call.id ?? calls.size}`, call.function?.name, call.function?.arguments);
		}
		if (event.type === "content_block_start" && event.content_block?.type === "tool_use")
			add(`a${event.index}`, event.content_block.name, "");
		if (event.type === "content_block_delta" && event.delta?.type === "input_json_delta")
			add(`a${event.index}`, "", event.delta.partial_json);
		for (const [at, block] of (event.content ?? []).entries()) {
			if (block?.type === "tool_use") add(`b${at}`, block.name, JSON.stringify(block.input ?? {}));
		}
	}
	return [...calls.values()].map((one) => ({ name: one.name, args: canonical(one.args) }));
}

/**
 * Whether an Anthropic stream ended properly.
 * @param {string} body - Response body.
 * @returns {{anthropic: boolean, error: boolean, stopped: boolean}|null} Null when the body is not an Anthropic stream.
 */
export function streamState(body) {
	const text = String(body ?? "");
	if (!/^event:\s*message_start/m.test(text)) return null;
	return { anthropic: true, error: /^event:\s*error/m.test(text), stopped: /^event:\s*message_stop/m.test(text) };
}

/**
 * Parse a `log-proxy.mjs` line into a compact record (bodies are reduced to what the checks need).
 * @param {string} line - Line.
 * @returns {object} Record: `{ id, dir, t, ... }`.
 */
export function parseProxy(line) {
	const entry = JSON.parse(line);
	const record = { id: entry.id, dir: entry.dir, t: Date.parse(entry.t) };
	if (entry.dir === "req") {
		const body = entry.body ?? "";
		let messages = 0;
		let opener = "";
		try {
			const list = JSON.parse(body).messages ?? [];
			messages = list.length;
			const first = list.find((message) => message.role === "user");
			opener = (typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "")).slice(0, 4000);
		} catch {
			// not JSON (a probe)
		}
		return {
			...record,
			method: entry.method,
			hash: crypto.createHash("sha1").update(body).digest("hex"),
			opener,
			url: entry.url,
			bytes: entry.bytes ?? body.length,
			messages,
			tags: [...new Set([...body.matchAll(TAG)].map((match) => match[1]))],
			summary: /detailed summary of the conversation|summary of the conversation so far/i.test(body)
		};
	}
	if (entry.dir === "res") {
		const used = [...(entry.body ?? "").matchAll(/"(?:prompt|input)_tokens":\s*(\d+)/g)].at(-1);
		return {
			...record,
			status: entry.status,
			ms: entry.ms,
			first_ms: entry.first_ms,
			bytes: entry.bytes,
			tokens: used ? Number(used[1]) : null,
			sawEnd: entry.saw_end,
			closedAfterEnd: Boolean(entry.closed_after_end),
			calls: toolCallsIn(entry.body),
			stream: streamState(entry.body)
		};
	}
	return { ...record, ms: entry.ms, status: entry.status, bytes: entry.bytes, reason: entry.reason ?? entry.error, sawEnd: entry.saw_end };
}

/**
 * Join proxy records into requests: `{ id, req, first?, end? }` where `end` is the `res`, `abort` or `error` record.
 * @param {object[]} items - Records.
 * @returns {{id: number, req: any, first?: any, end?: any}[]} Requests in start order.
 */
export function requestsOf(items) {
	const map = new Map();
	for (const item of items) {
		const request = map.get(item.id) ?? { id: item.id };
		if (item.dir === "req") request.req = item;
		else if (item.dir === "first") request.first = item;
		else if (item.dir === "content") request.content = item;
		else request.end ??= item;
		map.set(item.id, request);
	}
	return [...map.values()].filter((request) => request.req);
}

/**
 * Requests that have started but have no `res`, `abort` or `error` record yet.
 * @param {object[]} items - Records.
 * @returns {any[]} Requests in flight.
 */
export const inFlight = (items) => requestsOf(items).filter((request) => !request.end);

/**
 * Which upstream requests belong to each of several conversations, told apart by the whole text each one opened with (a prefix would match the
 * requests of another conversation that opens alike).
 * @param {string[]} openings - The first user message of each conversation.
 * @param {any[]} requests - Upstream requests from `requestsOf`.
 * @returns {{own: any[][], shared: any[]}} The requests of each conversation, and the ones that match more than one of them.
 */
export function matchOwn(openings, requests) {
	const norm = (text) => String(text).replace(/[^A-Za-z0-9]+/g, "");
	const own = openings.map((opening) => {
		const whole = norm(opening);
		return whole ? requests.filter((r) => norm(r.req.opener).includes(whole)) : [];
	});
	const shared = requests.filter((r) => own.filter((list) => list.includes(r)).length > 1);
	return { own, shared };
}

/**
 * Whether any request of one group was streaming at the same moment as any request of another.
 * @param {any[]} left - Requests (from `requestsOf`).
 * @param {any[]} right - Requests.
 * @returns {boolean} True when two streams overlapped.
 */
export function overlapBetween(left, right) {
	const span = (request) => [request.first?.t ?? Infinity, request.end?.t ?? Infinity];
	return left.some((a) =>
		right.some((b) => {
			const [as, ae] = span(a);
			const [bs, be] = span(b);
			return Math.max(as, bs) < Math.min(ae, be);
		})
	);
}

/**
 * The most requests that were streaming (first byte to end) at the same moment within a window.
 * @param {any[]} requests - From `requestsOf`.
 * @param {number} from - Window start (epoch ms).
 * @param {number} to - Window end (epoch ms).
 * @returns {number} Peak overlap.
 */
export function overlap(requests, from, to) {
	const edges = [];
	for (const request of requests) {
		if (!request.first) continue;
		const start = Math.max(from, request.first.t);
		const end = Math.min(to, request.end?.t ?? to);
		if (end > start) edges.push([start, 1], [end, -1]);
	}
	edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let now = 0;
	let peak = 0;
	for (const [, change] of edges) {
		now += change;
		peak = Math.max(peak, now);
	}
	return peak;
}

/**
 * Read a JSONL file whole (lines that do not parse are skipped).
 * @param {string} file - Path.
 * @returns {any[]} Rows.
 */
export function readRows(file) {
	if (!fs.existsSync(file)) return [];
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line)];
			} catch {
				return [];
			}
		});
}

/**
 * Content blocks of a transcript row's message.
 * @param {any} row - Transcript row.
 * @returns {any[]} Blocks (a string content becomes one text block).
 */
export function blocks(row) {
	const content = row?.message?.content;
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? content : [];
}

/** The Claude Code version the debug-log samples were captured from. */
export const patternsFrom = "2.1.357";

/**
 * Lines in the Claude Code debug log that mean the API or the stream had trouble. The samples are real lines from Claude Code 2.1.357:
 * the API error and the streaming fallback came from an upstream that answered the wrong thing, the stall warning from a server that
 * sent a first chunk and then nothing (Claude Code asked directly, without the translator, which keeps a stream alive with its own
 * keep-alive events). `selfTest` fails the run when a pattern no longer matches its own sample, so a changed wording cannot turn the
 * check into one that never matches. That is all the self-test proves: it compares each pattern with the sample next to it, not with whatever
 * a newer Claude Code prints, so `interactive.mjs` also warns when Claude Code is not the version the samples came from
 * (`patternsFrom`), and checks the requests themselves (status codes, repeated bodies) in a way that does not depend on any wording.
 */
export const trouble = [
	{
		name: "api error (retry)",
		re: /API error \(attempt \d+\/\d+\)/,
		sample:
			'2026-12-23T06:39:48.210Z [ERROR] API error (attempt 1/10): 502 502 {"type":"error","error":{"type":"api_error","message":"The upstream returned a body that is not JSON"}}'
	},
	{
		name: "streaming fallback",
		re: /Error streaming, falling back to non-streaming|triggering non-streaming fallback/,
		sample:
			"2026-12-23T06:39:48.187Z [ERROR] Error streaming, falling back to non-streaming mode: Stream ended without receiving any events"
	},
	{
		name: "stream idle (stall warning)",
		re: /\[WARN\] \[Stall\] stream_idle|Streaming idle (warning|timeout)/,
		sample: "2026-12-23T07:23:10.671Z [WARN] [Stall] stream_idle_partial lastChunkAgeMs=15000 bytesTotal=434 idleDeadlineMs=300000"
	},
	{
		name: "stream ended without events",
		re: /Stream completed without receiving message_start|Stream ended without receiving any events/,
		sample: "2026-12-23T06:39:48.186Z [ERROR] Stream completed without receiving message_start event - triggering non-streaming fallback"
	}
];

/**
 * Check every trouble pattern against its sample line.
 * @returns {void}
 */
export function selfTest() {
	for (const pattern of trouble) {
		if (!pattern.re.test(pattern.sample)) throw new Error(`debug-log pattern "${pattern.name}" does not match its own sample`);
	}
}
