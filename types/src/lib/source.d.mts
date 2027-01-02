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
/**
 * Iterate any supported source as raw items: a `ReadableStream`, an async iterable, an iterable, or a single
 * string / `Uint8Array` / object. Closing the returned iterator (early `break`, `return()`, a throw) cancels the
 * underlying stream or iterator so aborts propagate upstream.
 * @param {ReadableStream|AsyncIterable<unknown>|Iterable<unknown>|string|Uint8Array|any} source - Input source.
 * @returns {AsyncGenerator<any, void, undefined>} Raw items in order.
 */
export function items(source: ReadableStream | AsyncIterable<unknown> | Iterable<unknown> | string | Uint8Array | any): AsyncGenerator<any, void, undefined>;
/**
 * Iterate a source as decoded text. Strings pass through, `Uint8Array` chunks are decoded as streaming UTF-8
 * (multi-byte characters may span chunks).
 * @param {ReadableStream|AsyncIterable<string|Uint8Array>|Iterable<string|Uint8Array>|string|Uint8Array} source - Input source.
 * @returns {AsyncGenerator<string, void, undefined>} Text chunks.
 */
export function text(source: ReadableStream | AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array> | string | Uint8Array): AsyncGenerator<string, void, undefined>;
/**
 * Close a source: return its iterator, which cancels a `ReadableStream`. A locked one already has a reader that does that, and a source with no
 * async iterator (a string, an array) holds nothing open.
 * @param {any} source - Source.
 * @returns {Promise<void>} Resolves when the source is closed.
 */
export function release(source: any): Promise<void>;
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
export function closing<T>(generator: AsyncGenerator<T, void, undefined>, sources: any[], abandoned?: () => any): AsyncGenerator<T, void, undefined>;
