/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/log-proxy.mjs
 *	@Date: 2026-10-26T06:00:29-07:00 (1793019629)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T23:30:20-08:00 (1798011020)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A logging reverse proxy for one upstream: every request and response body is appended to
 * `<E2E_DIR>/logs/<LOG>.jsonl`, which shows exactly what the translator sent to the model and what came back. A line is one of
 * `req` (`bytes`, `body`), `res` (`status`, `ms`, `first_ms`, `bytes`, `body`), `abort` (the client closed before the upstream answer ended) or
 * `error` (the upstream failed mid-answer or could not be reached) and `first` (the first byte of the answer arrived, `ms` after the request),
 * all carrying the request `id` and an ISO time `t`, so a request's
 * start and end are known and in-flight overlap can be computed.
 *
 * `content` marks the first visible answer delta (a non-empty `content`, not reasoning), and `res` / `abort` carry `saw_end`: whether the stream's
 * own end marker (`[DONE]`, a finish reason or `message_stop`) went through before the connection closed. A client that closes right after
 * the end marker is recorded as a normal `res` with `closed_after_end`, not as an abort.
 *
 * Environment: `LISTEN` (default 8101), `LISTEN_SOCKET` (also listen on this unix socket, relative to its own folder after a chdir so the path
 * stays short), `TARGET` (upstream port on 127.0.0.1, or an `http://host:port` URL; default 8100), `LOG` (log name,
 * default `upstream`), `PROXY_IGNORE_CLOSE` (fault injection: do not react to the client going away), `PROXY_FAIL` (fault injection: answer requests whose URL contains this text with a 500), `PROXY_STREAM_ERROR=<url text>=<n>` (fault injection: the n-th request whose URL contains the text gets a 200 whose stream is a start event, an `event: error` and nothing more), `E2E_DIR`.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { logs } from "./paths.mjs";

fs.mkdirSync(logs, { recursive: true });
const file = path.join(logs, `${process.env.LOG ?? "upstream"}.jsonl`);
let count = 0;
let streamErrorSeen = 0;
const raw = process.env.TARGET ?? "8100";
const target = /^\d+$/.test(raw) ? { hostname: "127.0.0.1", port: Number(raw) } : new URL(raw);

/**
 * Append one JSON line to the log.
 * @param {object} entry - Log entry.
 * @returns {void}
 */
const record = (entry) => fs.appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);

const END_MARK = /\[DONE\]|"finish_reason":\s*"[a-z_]+"|message_stop/;
const CONTENT_MARK = /"content":\s*"[^"]/;

const handler = (req, res) => {
	const id = ++count;
	const parts = [];
	req.on("data", (part) => parts.push(part));
	req.on("end", () => {
		const body = Buffer.concat(parts);
		const started = Date.now();
		let first = null;
		let received = 0;
		let ended = false;
		let failed = false;
		let sawEnd = false;
		let sawContent = false;
		let tail = "";
		record({ id, dir: "req", method: req.method, url: req.url, bytes: body.length, body: body.toString() });
		// PROXY_FAIL=<text> (fault injection): answer requests whose URL contains the text with a 500 instead of forwarding them.
		if (process.env.PROXY_FAIL && req.url?.includes(process.env.PROXY_FAIL)) {
			const failure = JSON.stringify({ type: "error", error: { type: "api_error", message: "injected fault" } });
			res.writeHead(500, { "content-type": "application/json" });
			res.end(failure);
			record({ id, dir: "res", status: 500, ms: 0, first_ms: 0, bytes: failure.length, body: failure });
			return;
		}
		// PROXY_STREAM_ERROR=<text>=<n> (fault injection): a 200 whose stream carries an error event and never ends properly.
		const [errText, errNth] = String(process.env.PROXY_STREAM_ERROR ?? "").split(/=(?=[^=]*$)/);
		if (errText && req.url?.includes(errText) && (streamErrorSeen += 1) === Number(errNth || 1)) {
			const broken = `event: message_start\ndata: {"type":"message_start","message":{"id":"x","type":"message","role":"assistant","content":[],"model":"m","usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"injected stream error"}}\n\n`;
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(broken);
			record({ id, dir: "res", status: 200, ms: 0, first_ms: 0, bytes: broken.length, saw_end: false, body: broken });
			return;
		}
		const upstream = http.request(
			{
				host: target.hostname,
				port: Number(target.port || 80),
				path: req.url,
				method: req.method,
				headers: { ...req.headers, host: target.host ?? `${target.hostname}:${target.port}` }
			},
			(answer) => {
				res.writeHead(answer.statusCode, answer.headers);
				const reply = [];
				answer.on("data", (part) => {
					if (first === null) {
						first = Date.now() - started;
						record({ id, dir: "first", status: answer.statusCode, ms: first });
					}
					received += part.length;
					reply.push(part);
					tail = (tail + part.toString()).slice(-4096);
					if (!sawContent && CONTENT_MARK.test(tail)) {
						sawContent = true;
						record({ id, dir: "content", ms: Date.now() - started, bytes: received });
					}
					if (!sawEnd && END_MARK.test(tail)) sawEnd = true;
					res.write(part);
				});
				answer.on("end", () => {
					ended = true;
					res.end();
					record({
						id,
						dir: "res",
						status: answer.statusCode,
						ms: Date.now() - started,
						first_ms: first,
						bytes: received,
						saw_end: sawEnd,
						body: Buffer.concat(reply).toString()
					});
				});
				// The upstream dropped the connection before the answer was complete.
				answer.on("error", (error) => {
					// Destroying the upstream request after a client abort lands here too; the abort is already recorded.
					if (failed) return;
					failed = true;
					record({ id, dir: "error", where: "upstream-response", ms: Date.now() - started, bytes: received, error: String(error) });
					res.destroy();
				});
			}
		);
		upstream.on("error", (error) => {
			// Destroying the upstream request after a client abort also lands here; that case is already recorded as an abort.
			if (failed || ended || res.destroyed) return;
			failed = true;
			record({ id, dir: "error", where: "upstream-request", ms: Date.now() - started, bytes: received, error: String(error) });
			res.writeHead(502);
			res.end(String(error));
		});
		upstream.end(body);
		// The client (the translator) went away before the upstream answer was complete: a client abort.
		res.on("close", () => {
			// PROXY_IGNORE_CLOSE=1 simulates a hop that does not pass a client abort on, to prove the abort checks can fail.
			if (process.env.PROXY_IGNORE_CLOSE) return;
			if (!ended && !failed) {
				failed = true;
				const ms = Date.now() - started;
				if (sawEnd) {
					// The stream's end marker had already gone through: the client only closed first. Complete, not an abort.
					record({ id, dir: "res", status: 200, ms, first_ms: first, bytes: received, saw_end: true, closed_after_end: true });
				} else {
					record({ id, dir: "abort", reason: "client closed before the upstream answer ended", ms, bytes: received, saw_end: false });
				}
			}
			upstream.destroy();
		});
	});
};
http.createServer(handler).listen(Number(process.env.LISTEN ?? 8101), "127.0.0.1");
if (process.env.LISTEN_SOCKET) {
	// A unix socket path is limited to about 100 bytes, so listen on a relative name from inside its folder.
	process.chdir(path.dirname(process.env.LISTEN_SOCKET));
	fs.rmSync(path.basename(process.env.LISTEN_SOCKET), { force: true });
	http.createServer(handler).listen(path.basename(process.env.LISTEN_SOCKET));
}
