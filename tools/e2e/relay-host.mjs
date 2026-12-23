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
 * Everything that comes from the pod is hostile: the process on the other end can send any bytes. The relay therefore ends (exit 1) on any
 * protocol violation (a request id that is not new, a body frame that is empty or arrives after the request ended, an unknown frame type or a
 * malformed head, an abort for an id it never saw), counts the real upstream requests (not frames) against the caps, bounds what it buffers
 * and what it logs, stops after `RELAY_MAX_REFUSED` refused requests, stops reading the pod while the pod is not reading, and prints the
 * pod's stderr only as prefixed lines of printable ASCII.
 *
 * Environment: `RELAY_UPSTREAM` (required, an `http://host:port` URL; never printed), `RELAY_MAX_SECONDS` (run time limit, default 7200),
 * `RELAY_MAX_REQUESTS` (upstream requests in total, default 2000), `RELAY_MAX_CONCURRENT` (default 32), `RELAY_MAX_BODY` (bytes of one request
 * body, default 4194304), `RELAY_MAX_BUFFER` (bytes of request bodies held at once, default 67108864), `RELAY_MAX_REFUSED` (default 50),
 * `RELAY_MAX_LOG` (bytes the log may grow to, default 8388608), `RELAY_LOG` (JSON lines file for the relay's own log; default stderr),
 * `RELAY_FAULT=ignore-abort` (fault injection: client aborts are not passed on, and the host says so in its report).
 */
import http from "node:http";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { frame, FrameReader, clean, REQ, BODY, END, RES, RBODY, REND, ABORT, DENY, HELLO, NOTE, CHUNK } from "./relay-frames.mjs";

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

/**
 * Read a whole-number setting; a value that is not a number in range stops the relay before anything starts.
 * @param {string} name - Environment variable.
 * @param {number} fallback - Default.
 * @param {number} min - Smallest accepted.
 * @param {number} max - Largest accepted.
 * @returns {number} The value.
 */
function setting(name, fallback, min, max) {
	const raw = env[name];
	if (raw === undefined || raw === "") return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min || value > max) {
		console.error(`relay-host: ${name} must be a whole number from ${min} to ${max}`);
		process.exit(2);
	}
	return value;
}
const limits = {
	seconds: setting("RELAY_MAX_SECONDS", 7200, 1, 86400),
	requests: setting("RELAY_MAX_REQUESTS", 2000, 1, 1_000_000),
	concurrent: setting("RELAY_MAX_CONCURRENT", 32, 1, 1000),
	body: setting("RELAY_MAX_BODY", 4 * 1024 * 1024, 1, 1024 * 1024 * 1024),
	buffer: setting("RELAY_MAX_BUFFER", 64 * 1024 * 1024, 1, 4 * 1024 * 1024 * 1024),
	refused: setting("RELAY_MAX_REFUSED", 50, 1, 100000),
	log: setting("RELAY_MAX_LOG", 8 * 1024 * 1024, 1024, 1024 * 1024 * 1024)
};
/** Largest frame the pod may send: a body piece (`CHUNK`) or a request head. */
const MAX_POD_FRAME = CHUNK;
const MAX_HEAD = 16 * 1024;
const MAX_PATH = 2048;
/** Bytes written to the pod and not yet taken: at the first the pod is no longer read, at the second the relay stops. */
const SLOW = 4 * 1024 * 1024;
const STUCK = 64 * 1024 * 1024;

const command = process.argv.slice(process.argv.indexOf("--") + 1);
if (!env.RELAY_UPSTREAM || process.argv.indexOf("--") < 0 || !command.length) {
	console.error("usage: RELAY_UPSTREAM=http://<host>:<port> node relay-host.mjs -- <command that starts relay-pod.mjs>");
	process.exit(2);
}
let upstream;
try {
	upstream = new URL(env.RELAY_UPSTREAM);
} catch {
	console.error("relay-host: RELAY_UPSTREAM is not a URL (its value is not printed); use http://<host>:<port>");
	process.exit(2);
}
if (upstream.protocol !== "http:") {
	console.error("relay-host: RELAY_UPSTREAM must be an http:// URL (its value is not printed)");
	process.exit(2);
}
const logFile = env.RELAY_LOG ? fs.openSync(env.RELAY_LOG, "a") : null;
let logged = 0;
/**
 * Write one log line (never the upstream address). Method and path come from the pod, so they are cut and escaped; the log stops growing at
 * `RELAY_MAX_LOG` bytes.
 * @param {object} entry - What happened.
 * @returns {void}
 */
const log = (entry) => {
	const safe = { ...entry };
	if ("method" in safe) safe.method = clean(safe.method, 16);
	if ("path" in safe) safe.path = clean(safe.path, 200);
	let line = `${JSON.stringify({ t: new Date().toISOString(), ...safe })}\n`;
	if (logged + line.length > limits.log) {
		if (logged > limits.log) return;
		line = `${JSON.stringify({ t: new Date().toISOString(), event: "log-full", max: limits.log })}\n`;
		logged = limits.log + 1;
	}
	logged += line.length;
	if (logFile) fs.writeSync(logFile, line);
	else process.stderr.write(`relay-host: ${line}`);
};

// setpriv (util-linux) makes the exec command die with this process even when this process is killed (SIGKILL), which a handler cannot do.
const guard = spawnSync("setpriv", ["--pdeathsig", "SIGKILL", "true"]).status === 0 ? ["setpriv", "--pdeathsig", "SIGKILL", "--"] : [];
const child = spawn(guard[0] ?? command[0], [...guard.slice(1), ...(guard.length ? command : command.slice(1))], {
	stdio: ["pipe", "pipe", "pipe"],
	detached: true
});

// The pod's stderr is printed only as prefixed lines of printable ASCII, cut short, up to a total.
const STDERR_LINE = 300;
const STDERR_TOTAL = 256 * 1024;
let stderrSeen = 0;
let stderrPart = "";
child.stderr.on("data", (chunk) => {
	stderrPart += chunk.toString("latin1");
	const lines = stderrPart.split(/\r\n|\n|\r/);
	stderrPart = lines.pop().slice(-STDERR_LINE);
	for (const line of lines) {
		if (stderrSeen > STDERR_TOTAL) return;
		const text = clean(line, STDERR_LINE);
		stderrSeen += text.length + 1;
		process.stderr.write(`pod: ${text}\n`);
		if (stderrSeen > STDERR_TOTAL) process.stderr.write("pod: (output limit reached; the rest is dropped)\n");
	}
});
child.stderr.on("error", () => {});

/** @type {Map<number, {chunks: Buffer[], size: number, request: any, up: http.ClientRequest|null, answer: http.IncomingMessage|null, started: number}>} */
const open = new Map();
/** Ids of requests that were refused but whose body the pod may still be sending (until its END arrives). */
const refusedOpen = new Set();
/** Ids whose END has arrived. */
const ended = new Set();
/** Ids the pod aborted: frames for them that were already on their way are dropped. */
const aborted = new Set();
let maxId = 0;
let upstreamRequests = 0;
let refusals = 0;
let buffered = 0;
let finished = false;
const paused = new Set();

const send = (type, id, payload) => {
	if (finished || child.stdin.destroyed) return true;
	const ok = child.stdin.write(frame(type, id, payload));
	if (child.stdin.writableLength > STUCK) stop(1, "the pod is not reading");
	else if (child.stdin.writableLength > SLOW) child.stdout.pause();
	return ok;
};
child.stdin.on("drain", () => {
	child.stdout.resume();
	for (const answer of paused) answer.resume();
	paused.clear();
});
child.stdin.on("error", () => {});

/**
 * Stop: cancel every open upstream request, end the exec command's whole process group, and exit.
 * @param {number} code - Exit code.
 * @param {string} why - Reason for the log.
 * @returns {void}
 */
function stop(code, why) {
	if (finished) return;
	finished = true;
	log({ event: "stop", why, open: open.size, requests: upstreamRequests, refused: refusals });
	for (const entry of open.values()) {
		entry.up?.destroy();
		entry.answer?.destroy();
	}
	open.clear();
	for (const signal of ["SIGTERM", "SIGKILL"]) {
		try {
			process.kill(-child.pid, signal);
		} catch {
			// the group is already gone
		}
	}
	setTimeout(() => process.exit(code), 200);
}

/**
 * The pod broke the protocol: nothing it sends can be trusted any more.
 * @param {string} why - What it did (fixed text, never the pod's own).
 * @returns {void}
 */
const violation = (why) => stop(1, `protocol violation: ${why}`);

const reader = new FrameReader((type, id, payload) => {
	if (finished) return;
	if (type === REQ) {
		if (id <= maxId) return violation("a request id was not new");
		if (payload.length > MAX_HEAD) return violation("the request head is too big");
		maxId = id;
		let request;
		try {
			request = JSON.parse(payload.toString());
		} catch {
			return violation("the request head is not JSON");
		}
		const headers = request?.headers;
		const goodHeaders =
			headers && typeof headers === "object" && !Array.isArray(headers) && Object.values(headers).every((v) => typeof v === "string");
		if (typeof request?.method !== "string" || typeof request?.path !== "string" || !goodHeaders)
			return violation("the request head has the wrong shape");
		return begin(id, request);
	}
	if (type === ABORT) {
		const entry = open.get(id);
		if (!entry) {
			if (id > maxId || id === 0) return violation("an abort for a request that was never opened");
			refusedOpen.delete(id);
			aborted.add(id);
			return;
		}
		if (env.RELAY_FAULT === "ignore-abort") {
			// Fault injection: an abort that is not passed on, so the upstream request keeps running.
			log({ event: "abort-ignored", id });
			aborted.add(id);
			return void send(NOTE, id, { event: "abort", id, upstream: false, ms: Date.now() - entry.started });
		}
		log({ event: "abort", id });
		aborted.add(id);
		const live = Boolean(entry.up && !entry.up.destroyed);
		entry.up?.destroy();
		entry.answer?.destroy();
		release(id, entry);
		return void send(NOTE, id, { event: "abort", id, upstream: live, ms: Date.now() - entry.started });
	}
	if (type === BODY || type === END) {
		if (aborted.has(id)) return;
		if (ended.has(id)) return violation("a frame arrived after the request's END");
		const entry = open.get(id);
		const refused = refusedOpen.has(id);
		if (!entry && !refused) return violation("a body frame for a request that is not open");
		if (type === BODY && payload.length === 0) return violation("an empty body frame");
		if (type === END) {
			ended.add(id);
			if (refused) return void refusedOpen.delete(id);
			return forward(id, entry);
		}
		if (refused) return; // the body of a refused request is read and thrown away
		entry.size += payload.length;
		if (entry.size > limits.body) return refuse(id, 413, "request body over the relay's size cap", entry.request);
		if (buffered + payload.length > limits.buffer) return refuse(id, 413, "the relay's buffer is full", entry.request);
		buffered += payload.length;
		entry.chunks.push(Buffer.from(payload));
		return;
	}
	return violation("an unknown frame type");
}, MAX_POD_FRAME);

/**
 * Forget a request and give back what it buffered.
 * @param {number} id - Request id.
 * @param {{size: number, chunks: Buffer[]}} entry - The request.
 * @returns {void}
 */
function release(id, entry) {
	if (open.get(id) === entry) open.delete(id);
	buffered -= entry.chunks.reduce((sum, one) => sum + one.length, 0);
	entry.chunks = [];
}

/**
 * Answer a request with an error before any upstream answer. Too many refusals end the relay.
 * @param {number} id - Request id.
 * @param {number} status - Status.
 * @param {string} message - Message for the pod (never the upstream address).
 * @param {{method?: string, path?: string}} request - The request head, for the log.
 * @returns {void}
 */
function refuse(id, status, message, request) {
	const entry = open.get(id);
	if (entry) release(id, entry);
	if (!ended.has(id)) refusedOpen.add(id);
	refusals += 1;
	log({ event: "refused", id, status, method: request?.method, path: request?.path, why: message });
	send(DENY, id, { status, message });
	if (refusals >= limits.refused) stop(1, "too many refused requests");
}

/**
 * A request arrived from the pod: check it against the allowlist and the caps.
 * @param {number} id - Request id.
 * @param {{method: string, path: string, headers: Record<string, string>}} request - Request head.
 * @returns {void}
 */
function begin(id, request) {
	if (request.path.length > MAX_PATH) return refuse(id, 414, "the path is too long", request);
	if (!allowed.has(`${request.method} ${request.path}`)) return refuse(id, 403, "this method and path are not relayed", request);
	if (open.size >= limits.concurrent) return refuse(id, 429, "too many concurrent requests", request);
	open.set(id, { chunks: [], size: 0, request, up: null, answer: null, started: Date.now() });
}

/**
 * The whole request body is here: send it upstream and relay the answer as it arrives. This is the only place an upstream request starts,
 * so `RELAY_MAX_REQUESTS` counts real requests however many frames the pod sends.
 * @param {number} id - Request id.
 * @param {any} entry - The request.
 * @returns {void}
 */
function forward(id, entry) {
	if (upstreamRequests >= limits.requests) return refuse(id, 429, "the relay's request cap is used up", entry.request);
	upstreamRequests += 1;
	const body = Buffer.concat(entry.chunks);
	buffered -= entry.chunks.reduce((sum, one) => sum + one.length, 0);
	entry.chunks = [];
	const headers = { host: upstream.host, "accept-encoding": "identity", "content-length": String(body.length) };
	for (const [name, value] of Object.entries(entry.request.headers)) if (passHeaders.has(name)) headers[name] = value;
	const started = Date.now();
	entry.started = started;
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
		stop(1, `bad stream: ${clean(error.message, 100)}`);
	}
});
child.on("exit", (code) => stop(1, `the exec command ended (${code})`));
child.stdout.on("end", () => stop(1, "the stream from the pod half ended"));
setTimeout(() => stop(3, "time limit"), limits.seconds * 1000).unref();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stop(130, signal));
process.on("exit", () => {
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// already gone
	}
});
send(HELLO, 0);
log({ event: "start", allowed: [...allowed], limits });
