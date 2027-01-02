/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: src/api/stream.mjs
 *	@Date: 2026-10-25T12:29:36-07:00 (1792956576)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T22:52:54-08:00 (1796021574)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Root api: convert a streaming upstream reply to client events.
 * @module @cldmv/llm-translator/stream
 */
import { context, self } from "../lib/runtime.mjs";
import { capture } from "../lib/capture.mjs";
import { messages } from "../lib/sse.mjs";
import * as vllm from "../lib/vllm.mjs";
import { closing, drop } from "../lib/source.mjs";
import { RESPONSES, CONVERSE } from "../lib/protocol.mjs";
import { events } from "../lib/eventstream.mjs";

/**
 * Rewrite the model name carried by a client event back to the name the client asked for.
 * @param {*} data - Event payload.
 * @param {string | undefined} model - Client model name.
 * @returns {*} Payload with the model restored.
 */
function restore(data, model) {
	if (!model || !data || typeof data !== "object") return data;
	if (data.message && typeof data.message === "object" && data.message.model !== undefined) {
		return { ...data, message: { ...data.message, model } };
	}
	return data.model === undefined ? data : { ...data, model };
}

/**
 * Does a Chat Completions chunk end the answer: a choice with a `finish_reason`, or the usage-only chunk (`choices: []`)?
 * Text a driver is still holding has to go out before it.
 * @param {*} data - Chunk payload.
 * @returns {boolean} True for a finish or usage-only chunk.
 */
function ends(data) {
	return (
		Boolean(data) && Array.isArray(data.choices) && (data.choices.length === 0 || data.choices.some((choice) => choice?.finish_reason))
	);
}

/**
 * Convert an upstream SSE stream to client events: Anthropic events (`message_start`, `content_block_*`, ...) for the
 * Anthropic front, Chat Completions chunks followed by `"[DONE]"` for the OpenAI front. Pings are added by the SSE writer. Closing the
 * events, also before the first read, closes the source.
 * @param {ReadableStream | AsyncIterable<string | Uint8Array> | string} source - Upstream SSE bytes or text.
 * @param {any} state - The `state` returned by `request`.
 * @returns {AsyncIterable<{event?: string, data: *}>} Client events.
 */
export function stream(source, state) {
	// Closed before its first read, none of the converters runs, so the source is dropped here.
	const converted = /** @type {AsyncGenerator<{event?: string, data: any}, void, undefined>} */ (translate(source, state));
	return closing(converted, [], () => drop(source));
}

/**
 * The conversion behind {@link stream}.
 * @param {ReadableStream | AsyncIterable<string | Uint8Array> | string} source - Upstream SSE bytes or text.
 * @param {any} state - The `state` returned by `request`.
 * @returns {AsyncIterable<{event?: string, data: *}>} Client events.
 */
function translate(source, state) {
	const c = capture(self, context, state.front);
	const endpoint = c.endpoint(state.upstream);
	const driver = c.driver(endpoint);
	const settings = c.settings(endpoint, c.protocol(endpoint, state));
	const convert = state.native ? null : c.converters(state);
	// A driver's chunk normalizer reads Chat Completions chunks, which Responses events are not.
	const normalize = c.protocol(endpoint, state) === RESPONSES ? undefined : driver.chunk;
	const ctx = { endpoint, settings, state };
	// A driver whose server streams binary event stream frames (Amazon Bedrock) has them read into the same `{ event, data }` messages SSE gives.
	const input = /** @type {any} */ (
		driver.info.frames === "eventstream" ? events(/** @type {any} */ (source), state.protocol === CONVERSE ? "converse" : "invoke") : source
	);
	/**
	 * Chunks the driver's normalizer was still holding when the stream ended (`flush(ctx)`), as upstream messages.
	 * @returns {AsyncGenerator<{data: *}>} Messages to emit before the stream closes.
	 */
	async function* flushed() {
		for (const held of (await driver.flush?.(ctx)) ?? []) yield { data: held };
	}
	if (convert && !normalize) return convert.stream(input, state.convert, settings);
	if (convert) {
		return convert.stream(
			(async function* () {
				for await (const message of messages(input)) {
					if (message.data !== "[DONE]") yield await normalize(message.data, ctx);
				}
				for await (const message of flushed()) yield message.data;
			})(),
			state.convert,
			settings
		);
	}
	// A driver that can hold text back (it has `flush`) may still release some after the finish and usage chunks, so those two are kept
	// back until the stream ends and go out after the released text: the answer is complete before it is finished.
	const holding = Boolean(normalize && driver.flush);
	const native = (async function* () {
		const tail = [];
		let closed = false;
		for await (const message of messages(input)) {
			if (message.data === "[DONE]") {
				// Held text goes out before the sentinel.
				for await (const held of flushed()) yield { data: restore(held.data, state.model) };
				yield* tail.splice(0);
				closed = true;
				yield message;
				continue;
			}
			const data = normalize ? await normalize(message.data, ctx) : message.data;
			const out = { ...message, data: restore(data, state.model) };
			if (holding && ends(data)) tail.push(out);
			else yield out;
		}
		if (!closed) {
			for await (const held of flushed()) yield { data: restore(held.data, state.model) };
			yield* tail;
		}
	})();
	return state.messages ? vllm.stream(native) : native;
}
