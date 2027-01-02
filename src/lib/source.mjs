/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: src/lib/source.mjs
 *	@Date: 2026-10-25T12:28:19-07:00 (1792956499)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T22:53:00-08:00 (1796021580)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Normalize the many shapes a streaming body can arrive in, and close what a stream was made over.
 */

import { isErrored } from "node:stream";

/**
 * Iterate any supported source as raw items: a `ReadableStream`, an async iterable, an iterable, or a single
 * string / `Uint8Array` / object. Closing the returned iterator (early `break`, `return()`, a throw) cancels the
 * underlying stream or iterator so aborts propagate upstream.
 * @param {ReadableStream|AsyncIterable<unknown>|Iterable<unknown>|string|Uint8Array|any} source - Input source.
 * @returns {AsyncGenerator<any, void, undefined>} Raw items in order.
 */
export async function* items(source) {
	if (typeof source?.getReader === "function") {
		const reader = source.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				yield value;
			}
		} finally {
			await reader.cancel().catch(() => {});
		}
	} else if (typeof source?.[Symbol.asyncIterator] === "function") {
		yield* source;
	} else if (typeof source !== "string" && typeof source?.[Symbol.iterator] === "function" && !(source instanceof Uint8Array)) {
		for (const value of source) yield value;
	} else {
		yield source;
	}
}

/**
 * Iterate a source as decoded text. Strings pass through, `Uint8Array` chunks are decoded as streaming UTF-8
 * (multi-byte characters may span chunks).
 * @param {ReadableStream|AsyncIterable<string|Uint8Array>|Iterable<string|Uint8Array>|string|Uint8Array} source - Input source.
 * @returns {AsyncGenerator<string, void, undefined>} Text chunks.
 */
export async function* text(source) {
	const decoder = new TextDecoder();
	for await (const value of items(source)) {
		yield typeof value === "string" ? value : decoder.decode(value, { stream: true });
	}
	const rest = decoder.decode();
	if (rest) yield rest;
}

/**
 * Close a source: destroy a Node stream (anything with `pipe`, `destroy` and `on`), else call its `cancel()` if it has one, as a
 * `ReadableStream` does, else return its iterator. Left alone are a locked stream (its reader cancels it), a source with nothing left to close
 * (an errored, ended or destroyed stream, or one whose iterator cannot be had) and one with neither (a string, an array, a sync generator): sync
 * iterators are not closed here.
 * @param {any} source - Source.
 * @returns {Promise<void>} Resolves when the source is closed.
 */
export async function release(source) {
	// An errored stream is over, and closing it would only hand back its error.
	if (source?.locked === true || isErrored(source)) return;
	// A Node stream's iterator is a generator, so returning one that never started leaves the stream open.
	if (typeof source?.pipe === "function" && typeof source.destroy === "function" && typeof source.on === "function") {
		if (source.destroyed || source.readableEnded) return;
		// Destroying can make it emit `error` (a response cut off from its socket, say), which must not go unhandled.
		source.on("error", () => {});
		source.destroy();
		return;
	}
	// Before the iterator: one that never started, or has no `return`, closes nothing, and a runtime's `ReadableStream` may have none.
	if (typeof source?.cancel === "function") {
		await source.cancel();
		return;
	}
	let iterator;
	try {
		iterator = source?.[Symbol.asyncIterator]?.();
	} catch {
		// Nothing can be read from it, so nothing here is open.
		return;
	}
	await iterator?.return?.();
}

/**
 * Drop a source nobody will read: start {@link release} without waiting for it, so a cancel that never settles holds nothing up, and ignore a
 * failure.
 * @param {any} source - Source.
 * @returns {void}
 */
export function drop(source) {
	release(source).catch(() => {});
}

/**
 * An iterator over a generator that wraps other sources, which closes them however it ends. A generator closed before its first `next()` never
 * runs, so neither its `finally` nor anything in it closes what it was made over.
 *
 * `return()` and `throw()` wait for the sources to close. A stream that ends on its own does not: its result is handed over at once, and a
 * failure to close is ignored. An error of the stream is never replaced by one from closing.
 * @template T
 * @param {AsyncGenerator<T, void, undefined>} generator - The generator.
 * @param {any[]} sources - What it reads from.
 * @param {() => any} [abandoned] - Does the work of the generator's `finally` when it is closed without having started.
 * @returns {AsyncGenerator<T, void, undefined>} The same items.
 */
export function closing(generator, sources, abandoned) {
	let started = false;
	const ignore = () => {};
	/**
	 * Close the sources.
	 * @param {boolean} [idle] - The generator never started.
	 * @returns {Promise<unknown>} Resolves when everything is closed.
	 */
	const close = (idle = false) => Promise.all([...sources.map(release), ...(idle && abandoned ? [(async () => abandoned())()] : [])]);
	const iterator = {
		[Symbol.asyncIterator]() {
			return this;
		},
		async next() {
			started = true;
			let result;
			try {
				result = await generator.next();
			} catch (error) {
				close().catch(ignore);
				throw error;
			}
			if (result.done) close().catch(ignore);
			return result;
		},
		async return(value) {
			const idle = !started;
			started = true;
			let result;
			try {
				result = await generator.return(value);
			} catch (error) {
				await close(idle).catch(ignore);
				throw error;
			}
			await close(idle);
			return result;
		},
		async throw(cause) {
			const idle = !started;
			started = true;
			let result;
			try {
				result = await generator.throw(cause);
			} catch (error) {
				await close(idle).catch(ignore);
				throw error;
			}
			if (result.done) await close(idle).catch(ignore);
			return result;
		},
		async [Symbol.asyncDispose]() {
			await iterator.return(undefined);
		}
	};
	return /** @type {AsyncGenerator<T, void, undefined>} */ (iterator);
}
