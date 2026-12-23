/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/relay-host.mjs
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
 * @fileoverview The host half of the upstream relay, run on the machine that can reach the model server. It starts the pod half through the
 * command after `--` (normally `k3s-test --exec <pod> -- 'node tools/e2e/relay-pod.mjs'`), talks to it in frames (`relay-frames.mjs`) over that
 * command's stdin and stdout, and forwards requests to one upstream. The address of that upstream comes only from the environment: it is
 * never written to a file, a log line, or an error sent to the pod. It runs in the foreground and stops when the stream ends.
 *
 * Only what the translator needs is forwarded, by exact method and path (below). Anything else is answered 403 and logged (method and path
 * only). Redirects are not followed and their `Location` is not passed on. Only a few request headers go upstream.
 *
 *   RELAY_UPSTREAM=http://<vllm-host>:8000 node tools/e2e/relay-host.mjs -- k3s-test --exec <pod> -- 'RELAY_PORT=8110 node tools/e2e/relay-pod.mjs'
 *
 * Environment: `RELAY_UPSTREAM` (required, an `http://host:port` URL), `RELAY_MAX_SECONDS` (run time limit, default 7200), `RELAY_MAX_REQUESTS`
 * (total requests, default 2000), `RELAY_MAX_CONCURRENT` (default 32), `RELAY_MAX_BODY` (request body bytes, default 4194304), `RELAY_LOG`
 * (JSON lines file for the relay's own log; default stderr), `RELAY_FAULT=ignore-abort` (fault injection: client aborts are not passed on).
 */
import http from "node:http";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { frame, FrameReader, REQ, BODY, END, RES, RBODY, REND, ABORT, DENY, HELLO, MAX_FRAME, CHUNK } from "./relay-frames.mjs";

/** What the translator sends to the model server: probes of the server type and version, tokenizing, and the chat calls. */
export const allowed = new Set([
	"GET /v1/models",
	"GET /version",
	"GET /props",
	"GET /api/version",
	"GET /api/v0/models",
	"POST /tokenize",
	"POST /v1/tokenize",
	"POST /v1/chat/completions",
	"POST /v1/messages"
]);
const passHeaders = new Set(["content-type", "accept"]);
const env = process.env;
const limits = {
	seconds: Number(env.RELAY_MAX_SECONDS ?? 7200),
	requests: Number(env.RELAY_MAX_REQUESTS ?? 2000),
	concurrent: Number(env.RELAY_MAX_CONCURRENT ?? 32),
	body: Number(env.RELAY_MAX_BODY ?? 4 * 1024 * 1024)
};
const command = process.argv.slice(process.argv.indexOf("--") + 1);
if (!env.RELAY_UPSTREAM || process.argv.indexOf("--") < 0 || !command.length) {
	console.error("usage: RELAY_UPSTREAM=http://<host>:<port> node relay-host.mjs -- <command that starts relay-pod.mjs>");
	process.exit(2);
}
const upstream = new URL(env.RELAY_UPSTREAM);
if (upstream.protocol !== "http:") {
	console.error("relay-host: RELAY_UPSTREAM must be an http:// URL");
	process.exit(2);
}
const logFile = env.RELAY_LOG ? fs.openSync(env.RELAY_LOG, "a") : null;
/**
 * Write one log line (never the upstream address).
 * @param {object} entry - What happened.
 * @returns {void}
 */
const log = (entry) => {
	const line = JSON.stringify({ t: new Date().toISOString(), ...entry });
	if (logFile) fs.writeSync(logFile, `${line}\n`);
	else console.error(`relay-host: ${line}`);
};

const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
/** @type {Map<number, {chunks: Buffer[], size: number, request: any, up: http.ClientRequest|null, answer: http.IncomingMessage|null, refused: boolean}>} */
const open = new Map();
let total = 0;
let finished = false;
const paused = new Set();

const send = (type, id, payload) => {
	if (finished || child.stdin.destroyed) return true;
	return child.stdin.write(frame(type, id, payload));
};
child.stdin.on("drain", () => {
	for (const answer of paused) answer.resume();
	paused.clear();
});
child.stdin.on("error", () => {});

/**
 * Stop: cancel every open upstream request and exit.
 * @param {number} code - Exit code.
 * @param {string} why - Reason for the log.
 * @returns {void}
 */
function stop(code, why) {
	if (finished) return;
	finished = true;
	log({ event: "stop", why, open: open.size, requests: total });
	for (const entry of open.values()) {
		entry.up?.destroy();
		entry.answer?.destroy();
	}
	open.clear();
	child.kill("SIGTERM");
	setTimeout(() => process.exit(code), 200);
}

const reader = new FrameReader((type, id, payload) => {
	if (type === REQ) return begin(id, JSON.parse(payload.toString()));
	const entry = open.get(id);
	if (!entry) return;
	if (type === ABORT && env.RELAY_FAULT === "ignore-abort") {
		// Fault injection: an abort that is not passed on, so the upstream request keeps running.
		log({ event: "abort-ignored", id });
	} else if (type === ABORT) {
		log({ event: "abort", id });
		entry.up?.destroy();
		entry.answer?.destroy();
		open.delete(id);
	} else if (type === BODY && !entry.refused) {
		entry.size += payload.length;
		if (entry.size > limits.body) return refuse(id, entry, 413, "request body over the relay's size cap");
		entry.chunks.push(Buffer.from(payload));
	} else if (type === END && !entry.refused) forward(id, entry);
}, MAX_FRAME);

/**
 * Answer a request with an error before any upstream answer.
 * @param {number} id - Request id.
 * @param {{refused: boolean}} entry - The request.
 * @param {number} status - Status.
 * @param {string} message - Message for the pod (never the upstream address).
 * @returns {void}
 */
function refuse(id, entry, status, message) {
	entry.refused = true;
	log({ event: "refused", id, status, method: entry.request?.method, path: entry.request?.path, why: message });
	send(DENY, id, { status, message });
	open.delete(id);
}

/**
 * A request arrived from the pod: check it against the allowlist and the caps.
 * @param {number} id - Request id.
 * @param {{method: string, path: string, headers: Record<string, any>}} request - Request head.
 * @returns {void}
 */
function begin(id, request) {
	const entry = { chunks: [], size: 0, request, up: null, answer: null, refused: false };
	open.set(id, entry);
	if (!allowed.has(`${request.method} ${request.path}`)) return refuse(id, entry, 403, "this method and path are not relayed");
	if (total >= limits.requests) return refuse(id, entry, 429, "the relay's request cap is used up");
	if ([...open.values()].filter((one) => !one.refused).length > limits.concurrent)
		return refuse(id, entry, 429, "too many concurrent requests");
	total += 1;
}

/**
 * The whole request body is here: send it upstream and relay the answer as it arrives.
 * @param {number} id - Request id.
 * @param {any} entry - The request.
 * @returns {void}
 */
function forward(id, entry) {
	const body = Buffer.concat(entry.chunks);
	const headers = { host: upstream.host, "accept-encoding": "identity", "content-length": String(body.length) };
	for (const [name, value] of Object.entries(entry.request.headers ?? {})) if (passHeaders.has(name)) headers[name] = value;
	const started = Date.now();
	entry.up = http.request(
		{ host: upstream.hostname, port: Number(upstream.port || 80), method: entry.request.method, path: entry.request.path, headers },
		(answer) => {
			entry.answer = answer;
			log({
				event: "answer",
				id,
				method: entry.request.method,
				path: entry.request.path,
				status: answer.statusCode,
				ms: Date.now() - started
			});
			// Redirects are passed on as plain statuses: Location is not forwarded and nothing is followed.
			send(RES, id, {
				status: answer.statusCode,
				headers: answer.headers["content-type"] ? { "content-type": answer.headers["content-type"] } : {}
			});
			answer.on("data", (part) => {
				for (let at = 0; at < part.length; at += CHUNK) {
					if (!send(RBODY, id, part.subarray(at, at + CHUNK))) {
						answer.pause();
						paused.add(answer);
					}
				}
			});
			answer.on("end", () => {
				send(REND, id);
				open.delete(id);
			});
			answer.on("error", () => {
				if (!open.has(id)) return;
				send(ABORT, id);
				open.delete(id);
			});
		}
	);
	entry.up.on("error", () => {
		// No address in the message for the pod.
		if (!open.has(id) || entry.answer) return;
		log({ event: "upstream-error", id, method: entry.request.method, path: entry.request.path });
		send(DENY, id, { status: 502, message: "the upstream could not be reached" });
		open.delete(id);
	});
	entry.up.end(body);
}

child.stdout.on("data", (chunk) => {
	try {
		reader.push(chunk);
	} catch (error) {
		stop(1, `bad stream: ${error.message}`);
	}
});
child.on("exit", (code) => stop(code === 0 ? 0 : 1, `the exec command ended (${code})`));
child.stdout.on("end", () => stop(0, "the stream ended"));
setTimeout(() => stop(3, "time limit"), limits.seconds * 1000).unref();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop(130, signal));
send(HELLO, 0);
log({ event: "start", allowed: [...allowed], limits });
