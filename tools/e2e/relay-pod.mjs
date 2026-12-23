/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/relay-pod.mjs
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
 * @fileoverview The pod half of the upstream relay: an HTTP server on loopback only that stands in for the model server. Every request is
 * framed (`relay-frames.mjs`) onto stdout, and the answers come back as frames on stdin; `relay-host.mjs` runs on the other side of that
 * stream (through `k3s-test --exec`, which passes stdin and stdout through) and talks to the real server. Only frames go to stdout, logs go
 * to stderr. The server starts listening when the host half's hello frame arrives, so a client that waits for the port waits for the relay.
 *
 * `GET /__relay/status` is answered here, never forwarded: `{ "up": true }` while the stream is open and `false` after it dropped. When the
 * stream drops, open requests get a 502 (or are cut when their answer had started) and so does every later request.
 *
 * Backpressure: when a client is slower than the stream, stdin is paused until it drains (so one slow client holds up the others), and a
 * request body is read only as fast as stdout accepts it.
 *
 * `GET /__relay/aborts` lists what the host half reported about each abort it was sent (`{ id, upstream, ms, at }`, `at` being the time this half
 * received it): `upstream: true` means the host cancelled a live upstream request, `false` that it did not. A check that an abort reached the
 * model server reads this, because the pod side alone cannot tell.
 *
 * When the stream to the host half drops, this half answers 502 for a few seconds and then exits (non-zero), so it never keeps its port.
 *
 * Environment: `RELAY_PORT` (required, the loopback port to listen on).
 */
import http from "node:http";
import { frame, FrameReader, REQ, BODY, END, RES, RBODY, REND, ABORT, DENY, HELLO, NOTE, CHUNK } from "./relay-frames.mjs";

const port = Number(process.env.RELAY_PORT);
if (!port) {
	console.error("relay-pod: RELAY_PORT is required");
	process.exit(2);
}
const log = (text) => console.error(`relay-pod: ${text}`);
const hop = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer"]);

/** @type {Map<number, {res: http.ServerResponse, ended: boolean}>} */
const open = new Map();
let nextId = 0;
let up = false;
let down = false;
let blocked = 0;
/** What the host half said about the aborts it was sent. */
const reports = [];

const send = (type, id, payload) => process.stdout.write(frame(type, id, payload));

/**
 * Answer a client with an error, or cut it when its answer had started.
 * @param {http.ServerResponse} res - Client response.
 * @param {number} status - Status.
 * @param {string} message - Message.
 * @returns {void}
 */
function fail(res, status, message) {
	if (res.headersSent) return void res.destroy();
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: { message, type: "relay_error" } }));
}

const reader = new FrameReader((type, id, payload) => {
	if (type === HELLO) {
		up = true;
		const server = http.createServer(serve);
		server.on("error", (error) => {
			log(`cannot listen on 127.0.0.1:${port}: ${error.code ?? error.message}`);
			process.exit(1);
		});
		server.listen(port, "127.0.0.1", () => log(`listening on 127.0.0.1:${port}`));
		return;
	}
	if (type === NOTE) {
		try {
			const note = JSON.parse(payload.toString());
			if (note?.event === "abort" && reports.length < 1000)
				reports.push({ id: Number(note.id), upstream: note.upstream === true, ms: Number(note.ms) || 0, at: Date.now() });
		} catch {
			// a note that is not JSON is ignored
		}
		return;
	}
	const entry = open.get(id);
	if (!entry) return;
	const { res } = entry;
	if (type === RES) {
		const head = JSON.parse(payload.toString());
		res.writeHead(head.status, head.headers);
		res.flushHeaders();
	} else if (type === RBODY) {
		if (!res.write(payload)) {
			blocked += 1;
			process.stdin.pause();
			res.once("drain", () => {
				blocked -= 1;
				if (!blocked) process.stdin.resume();
			});
		}
	} else if (type === REND) {
		entry.ended = true;
		open.delete(id);
		res.end();
	} else if (type === DENY) {
		const info = JSON.parse(payload.toString());
		entry.ended = true;
		open.delete(id);
		fail(res, info.status, info.message);
	} else if (type === ABORT) {
		entry.ended = true;
		open.delete(id);
		res.destroy();
	}
});

/**
 * Handle one client request.
 * @param {http.IncomingMessage} req - Request.
 * @param {http.ServerResponse} res - Response.
 * @returns {void}
 */
function serve(req, res) {
	if (req.url === "/__relay/status") {
		res.writeHead(200, { "content-type": "application/json" });
		return void res.end(JSON.stringify({ up: up && !down, open: open.size }));
	}
	if (req.url === "/__relay/aborts") {
		res.writeHead(200, { "content-type": "application/json" });
		return void res.end(JSON.stringify({ reports }));
	}
	if (down) return void fail(res, 502, "the relay stream is down");
	const id = ++nextId;
	const entry = { res, ended: false };
	open.set(id, entry);
	const headers = {};
	for (const [name, value] of Object.entries(req.headers)) if (!hop.has(name) && name !== "host") headers[name] = value;
	send(REQ, id, { method: req.method, path: req.url, headers });
	req.on("data", (part) => {
		for (let at = 0; at < part.length; at += CHUNK) {
			if (!send(BODY, id, part.subarray(at, at + CHUNK))) {
				req.pause();
				process.stdout.once("drain", () => req.resume());
			}
		}
	});
	req.on("end", () => send(END, id));
	// The client went away before the answer ended: cancel the upstream request at once.
	res.on("close", () => {
		if (!entry.ended && open.has(id)) {
			open.delete(id);
			if (!down) send(ABORT, id);
		}
	});
}

process.stdin.on("data", (chunk) => {
	try {
		reader.push(chunk);
	} catch (error) {
		log(`bad stream: ${error.message}`);
		drop();
	}
});
process.stdin.on("end", () => drop());
process.stdin.on("error", () => drop());
process.stdout.on("error", () => drop());

/** The stream to the host half is gone: fail everything open and answer 502 from now on. */
function drop() {
	if (down) return;
	down = true;
	log("the relay stream ended; open requests are failed");
	for (const [id, { res }] of open) {
		open.delete(id);
		fail(res, 502, "the relay stream dropped");
	}
	// Give the clients that are told 502 a moment, then leave: a half that stays would keep its port and answer 502 forever.
	setTimeout(() => process.exit(1), up ? 3000 : 0);
}
