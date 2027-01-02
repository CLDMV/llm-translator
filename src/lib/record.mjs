/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: src/lib/record.mjs
 *	@Date: 2026-11-06T12:00:00-08:00 (1793995200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T22:52:59-08:00 (1796021579)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Request and response capture (the `capture` option): one redacted record per exchange, written as a JSON file in a
 * directory or handed to a callback. Never affects the reply: a failing sink is reported once as a warning.
 * @module @cldmv/llm-translator/lib/record
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { closing, items } from "./source.mjs";
import { createDecoder } from "./eventstream.mjs";
import { warn } from "./warn.mjs";

/** Most characters of a stream kept per exchange, for the raw upstream text and for the client events each. */
export const STREAM_LIMIT = 1_000_000;

const SECRET = /key|token|secret|auth|cookie|password/i;

/**
 * Copy a header map with the value of every credential header replaced. A header is a credential when its name contains `key`,
 * `token`, `secret`, `auth`, `cookie` or `password` (this covers `authorization`, `proxy-authorization`, `x-api-key`, `api-key`).
 * @param {Record<string, any> | undefined} headers - Header map.
 * @returns {Record<string, any>} Copy with lowercase names.
 */
export function redact(headers) {
	/** @type {Record<string, any>} */
	const out = {};
	for (const [name, value] of Object.entries(headers ?? {})) out[name.toLowerCase()] = SECRET.test(name) ? "[redacted]" : value;
	return out;
}

/**
 * Validate the `capture` option.
 * @param {any} value - Raw option.
 * @returns {boolean} True when the value is `false`/`undefined`, a non-empty directory path or a function.
 */
export function valid(value) {
	return value === undefined || value === false || typeof value === "function" || (typeof value === "string" && value !== "");
}

const OFF = {
	/** No record is kept, so there is nothing to read a failed attempt's body for. */
	on: false,
	/** No record id while capture is off. */
	id: null,
	/**
	 * Capture is off: the stream is returned as it is.
	 * @param {any} source - Stream.
	 * @returns {any} The same stream.
	 */
	raw: (source) => source,
	/**
	 * Capture is off: the stream is returned as it is.
	 * @param {any} source - Stream.
	 * @returns {any} The same stream.
	 */
	events: (source) => source,
	/**
	 * Capture is off: nothing is recorded.
	 * @returns {void}
	 */
	reply() {},
	/**
	 * Capture is off: nothing is recorded.
	 * @returns {void}
	 */
	attempt() {}
};

/**
 * Take a body for a record: its JSON text as it is now, so that no later change to the object shows in the record. This only reads the
 * body, and only with capture on. It never throws.
 * @param {any} config - Normalized config.
 * @param {any} body - Body of a request.
 * @param {string} [text] - The JSON text of the body when the caller already made it (what it sends): it is used as it is.
 * @returns {{text?: string, failed?: string, told?: boolean} | undefined} Nothing with capture off. Else `text`, or `failed` with the reason when JSON cannot write the body (a cycle, a BigInt, a getter or `toJSON` that throws); `start` sets `told` once it has reported that.
 */
export function take(config, body, text) {
	if (!config.capture) return undefined;
	if (text !== undefined) return { text };
	try {
		return { text: JSON.stringify(body) };
	} catch (cause) {
		try {
			return { failed: String(cause instanceof Error ? cause.message : cause) };
		} catch {
			return { failed: "the reason could not be read" };
		}
	}
}

/**
 * Begin the record of one exchange. With `capture` unset this returns a stand-in that does nothing.
 * @param {{config: any, state: any}} ctx - Translator `{ config, state }`.
 * @param {{client?: any, upstream?: any, sent: any, front: string, requested: string | null, headers?: Record<string, string>, log?: any, exchange?: string | null, attempt: number}} exchange - The client body and the upstream body as `take` gave them (the record holds its own copy parsed from the text, or null when there is none), the upstream request (result of `request`), front, the logger of the request, and where this attempt sits: `exchange` is the id of the first attempt of the request (omit it for the first attempt) and `attempt` the 1-based number.
 * @returns {{on: boolean, id: string, raw: (source: any, frames?: "invoke" | "converse") => any, events: (source: any) => any, reply: (status: number, headers: Record<string, string>, body: any) => void, attempt: (response: any, failover?: string) => void}} Recorder: `id` is the record id (pass it as `exchange` for the later attempts), `raw` taps the upstream stream (for a stream of Amazon event stream frames, pass which API it comes from and the record holds the decoded events as Server-Sent Events text instead of the binary frames), `events` taps the client events and writes the record when the stream ends, `reply` writes the record of a non-stream reply, `attempt` writes the record of an attempt that did not produce the reply (`failover` is the reason the request moved on to the next endpoint, absent for the final failure).
 */
export function start({ config, state }, exchange) {
	const sink = config.capture;
	if (!sink) return OFF;
	const { sent } = exchange;
	const id = randomBytes(6).toString("hex");
	const time = Date.now();
	/**
	 * The record's own data of a body taken with `take`.
	 * @param {{text?: string} | undefined} taken - Result of `take`.
	 * @returns {any} Parsed body, or null.
	 */
	const parsed = (taken) => (taken?.text === undefined ? null : JSON.parse(taken.text));
	const record = {
		time,
		id,
		exchange: exchange.exchange ?? id,
		attempt: exchange.attempt,
		front: exchange.front,
		requested: exchange.requested,
		model: sent.body?.model ?? null,
		endpoint: sent.upstream,
		stream: sent.state.stream,
		client: { body: null },
		upstream: { url: sent.url, headers: redact(sent.headers), body: null },
		response: {}
	};
	let raw = "";
	let rawFull = false;
	let seen = 0;
	let truncated = false;
	const events = [];
	/**
	 * Hand the record to the sink; a failure is a warning (once per message), never an error for the request.
	 * @returns {void}
	 */
	const emit = () => {
		// Parsed only now, so an open stream holds the texts and not the data as well.
		record.client.body = parsed(exchange.client);
		record.upstream.body = parsed(exchange.upstream);
		try {
			if (typeof sink === "function") {
				const result = sink(record);
				if (typeof result?.then === "function") result.then(undefined, (cause) => problem(cause));
			} else {
				mkdirSync(path.resolve(sink), { recursive: true });
				writeFileSync(path.join(path.resolve(sink), `${time}-${id}.json`), `${JSON.stringify(record, null, 2)}\n`);
			}
		} catch (cause) {
			problem(cause);
		}
	};
	/**
	 * Report a failed capture write or callback.
	 * @param {any} cause - What failed.
	 * @returns {void}
	 */
	const problem = (cause) => {
		warn(
			config,
			state,
			`Could not capture the exchange (${cause instanceof Error ? cause.message : String(cause)}); the reply is not affected`,
			{
				type: "warning",
				kind: "capture",
				log: exchange.log
			}
		);
	};
	// A body the record cannot hold is reported once per request: every attempt is given the same `client`, which remembers it.
	const failed = exchange.client?.failed ?? exchange.upstream?.failed;
	if (failed !== undefined && exchange.client?.told !== true) {
		if (exchange.client) exchange.client.told = true;
		problem(failed);
	}
	return {
		on: true,
		id,
		raw(source, frames) {
			return (async function* () {
				const decoder = new TextDecoder();
				const events = frames === undefined ? null : createDecoder(frames);
				let broken = false;
				/**
				 * The text a chunk adds to the record: its characters, or, for event stream frames, the events they complete.
				 * @param {string | Uint8Array} chunk - Upstream chunk.
				 * @returns {string} Text.
				 */
				const text = (chunk) => {
					if (events === null) return typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
					if (broken) return "";
					try {
						return events
							.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
							.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
							.join("");
					} catch (cause) {
						// A stream that cannot be read is recorded as the error the client gets, and nothing after it.
						broken = true;
						return `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: cause.type, message: cause.message } })}\n\n`;
					}
				};
				for await (const chunk of items(source)) {
					if (!rawFull) {
						raw += text(chunk);
						if (raw.length > STREAM_LIMIT) {
							raw = raw.slice(0, STREAM_LIMIT);
							rawFull = true;
							truncated = true;
						}
					}
					yield chunk;
				}
			})();
		},
		events(source) {
			/**
			 * Finish the record with what the stream carried.
			 * @returns {void}
			 */
			const settle = () => {
				record.response = { status: 200, headers: redact(exchange.headers), raw, events, truncated };
				emit();
			};
			const recorded = (async function* () {
				try {
					for await (const event of items(source)) {
						if (seen <= STREAM_LIMIT) {
							const length = JSON.stringify(event).length;
							seen += length;
							if (seen > STREAM_LIMIT) truncated = true;
							else events.push(event);
						}
						yield event;
					}
				} finally {
					settle();
				}
			})();
			return closing(recorded, [source], settle);
		},
		reply(status, headers, body) {
			record.response = { status, headers: redact(headers), body };
			emit();
		},
		attempt(response, failover) {
			record.response = response.headers ? { ...response, headers: redact(response.headers) } : response;
			if (failover !== undefined) record.failover = failover;
			emit();
		}
	};
}
