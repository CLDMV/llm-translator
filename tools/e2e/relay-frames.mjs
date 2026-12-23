/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/relay-frames.mjs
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
 * @fileoverview The wire format of the upstream relay (`relay-pod.mjs` and `relay-host.mjs`). A frame is a 9-byte header (payload length as
 * u32, type as u8, request id as u32, all big-endian) followed by the payload. Nothing else may be written to the stream between the halves.
 */

export const REQ = 1; // pod -> host: JSON { method, path, headers }
export const BODY = 2; // pod -> host: a piece of the request body
export const END = 3; // pod -> host: the request body is complete
export const RES = 4; // host -> pod: JSON { status, headers }
export const RBODY = 5; // host -> pod: a piece of the response body
export const REND = 6; // host -> pod: the response is complete
export const ABORT = 7; // either way: cancel this request now
export const DENY = 8; // host -> pod: JSON { status, message }, the request was refused or failed before an answer started
export const HELLO = 9; // host -> pod: the relay is up
export const NOTE = 10; // host -> pod: JSON { event: "abort", id, upstream, ms }, what the host did about an ABORT (upstream: whether an upstream request was cancelled)

/** Largest payload of one frame; a larger one means the stream is broken. */
export const MAX_FRAME = 1024 * 1024;
/** Largest piece of a body sent in one frame. */
export const CHUNK = 64 * 1024;

/**
 * Build one frame.
 * @param {number} type - Frame type.
 * @param {number} id - Request id.
 * @param {Buffer|string|object} [payload] - Bytes, text, or an object sent as JSON.
 * @returns {Buffer} The frame.
 */
export function frame(type, id, payload = Buffer.alloc(0)) {
	const body = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
	const head = Buffer.alloc(9);
	head.writeUInt32BE(body.length, 0);
	head.writeUInt8(type, 4);
	head.writeUInt32BE(id, 5);
	return Buffer.concat([head, body]);
}

/** Splits a byte stream into frames. */
export class FrameReader {
	/**
	 * @param {(type: number, id: number, payload: Buffer) => void} onFrame - Called for every complete frame.
	 * @param {number} [max] - Largest accepted payload.
	 */
	constructor(onFrame, max = MAX_FRAME) {
		this.onFrame = onFrame;
		this.max = max;
		this.buffer = Buffer.alloc(0);
	}

	/**
	 * Feed bytes; throws when a frame is larger than the cap.
	 * @param {Buffer} chunk - Bytes.
	 * @returns {void}
	 */
	push(chunk) {
		this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
		while (this.buffer.length >= 9) {
			const length = this.buffer.readUInt32BE(0);
			if (length > this.max) throw new Error(`frame of ${length} bytes is over the ${this.max} byte cap`);
			if (this.buffer.length < 9 + length) return;
			const type = this.buffer.readUInt8(4);
			const id = this.buffer.readUInt32BE(5);
			const payload = this.buffer.subarray(9, 9 + length);
			this.buffer = this.buffer.subarray(9 + length);
			this.onFrame(type, id, payload);
		}
	}
}

/**
 * Make text safe to print or log: printable ASCII only (everything else, 0x7f-0x9f included, becomes a `\xNN` or `\u{...}` escape), cut at `max`.
 * Anything that comes from the pod goes through this before it reaches a terminal or a log.
 * @param {unknown} value - Text.
 * @param {number} [max] - Longest result (characters of input kept).
 * @returns {string} Safe text.
 */
export function clean(value, max = 200) {
	const text = String(value);
	let out = "";
	for (const char of text.slice(0, max)) {
		const code = char.codePointAt(0);
		if (code >= 0x20 && code <= 0x7e) out += char;
		else if (code <= 0xff) out += `\\x${code.toString(16).padStart(2, "0")}`;
		else out += `\\u{${code.toString(16)}}`;
	}
	return text.length > max ? `${out}...(${text.length} chars)` : out;
}
