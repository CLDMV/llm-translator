/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/relay-hostile.mjs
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
 * @fileoverview Hostile-pod cases for `relay-host.mjs`, repeatable: each case starts the host half against a counting stand-in upstream, with a
 * pod half that misbehaves on purpose, and measures what the host did (upstream requests made, how many at once, peak memory, log size, exit
 * code, what it printed). Every case has a bound it must stay inside; the exit code is the number of cases that broke their bound. The positive
 * cases (a normal request, a late abort, the body of a refused request) must keep working.
 *
 *   node tools/e2e/relay-hostile.mjs                  # all cases
 *   node tools/e2e/relay-hostile.mjs end-flood good   # some
 *   RELAY_HOST=<path to an older relay-host.mjs> node tools/e2e/relay-hostile.mjs   # the same cases against another copy (before / after)
 *
 * A case that runs away (host memory over 1.5 GiB, log over 512 MiB) is killed and counted as broken. Runs on the machine it is started on:
 * run it in a pod, never on a shared box. Environment: `RELAY_HOST` (the host half to test), `CASE_SECONDS` (longest a case runs, default 8),
 * `E2E_DIR` (scratch for the logs).
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dir } from "./paths.mjs";
import { frame, FrameReader, REQ, BODY, END, ABORT, RES } from "./relay-frames.mjs";

const here = fileURLToPath(import.meta.url);
const CHAT = { method: "POST", path: "/v1/chat/completions", headers: { "content-type": "application/json" } };

// ---- The pod half, misbehaving. `node relay-hostile.mjs --pod <case>`: frames on stdout, nothing else.
const podMode = process.argv[2] === "--pod";
if (podMode) {
	const name = process.argv[3];
	const out = (type, id, payload) => process.stdout.write(frame(type, id, payload));
	/**
	 * Write frames from `next` until the host closes the stream, ignoring nothing but pausing on a full pipe.
	 * @param {() => Buffer|null} next - The next frame (null ends it).
	 * @returns {void}
	 */
	const flood = (next) => {
		const pump = () => {
			for (;;) {
				const one = next();
				if (!one) return;
				if (!process.stdout.write(one)) return void process.stdout.once("drain", pump);
			}
		};
		pump();
	};
	process.stdout.on("error", () => process.exit(0));
	const keep = () => setInterval(() => {}, 1000);
	let id = 0;
	if (name === "end-flood") {
		out(REQ, 1, CHAT);
		out(BODY, 1, "{}");
		let n = 0;
		flood(() => (n++ < 300 ? frame(END, 1) : null));
		keep();
	} else if (name === "id-reuse") {
		let n = 0;
		flood(() => (n++ < 400 ? frame(n % 2 ? REQ : END, 1, n % 2 ? CHAT : "") : null));
		keep();
	} else if (name === "zero-body") {
		out(REQ, 1, CHAT);
		flood(() => frame(BODY, 1));
	} else if (name === "refused-no-read") {
		// Never reads stdin: the answers pile up on the host's side of the pipe.
		process.stdin.pause();
		flood(() => {
			id += 1;
			return Buffer.concat([frame(REQ, id, { method: "GET", path: "/secret", headers: {} }), frame(END, id)]);
		});
	} else if (name === "long-path") {
		const big = { method: "GET", path: `/${"a".repeat(900 * 1024)}`, headers: {} };
		flood(() => {
			id += 1;
			return Buffer.concat([frame(REQ, id, big), frame(END, id)]);
		});
	} else if (name === "long-path-small") {
		const small = { method: "GET", path: `/${"b".repeat(8 * 1024)}`, headers: {} };
		let n = 0;
		flood(() => {
			if (n++ >= 30) return null;
			id += 1;
			return Buffer.concat([frame(REQ, id, small), frame(END, id)]);
		});
		keep();
	} else if (name === "stderr-escape") {
		process.stderr.write("\x1b]0;pwned\x07\x1b[2J\x9b31m csi \x1b[?1049h line-two\rcarriage\n");
		process.stderr.write("x".repeat(5000) + "\n");
		out(REQ, 1, { method: "GET", path: "/\x1b[2J\x07", headers: {} });
		out(END, 1);
		keep();
	} else if (name === "unknown-id-abort") {
		out(ABORT, 99);
		keep();
	} else if (name === "body-after-end") {
		out(REQ, 1, CHAT);
		out(END, 1);
		out(BODY, 1, "late");
		keep();
	} else if (name === "unknown-frame") {
		out(77, 1, "x");
		keep();
	} else if (name === "bad-head") {
		out(REQ, 1, '{"method":5,"path":[],"headers":3}');
		keep();
	} else if (name === "good") {
		out(REQ, 1, CHAT);
		out(BODY, 1, '{"model":"m"}');
		out(END, 1);
		keep();
	} else if (name === "late-abort") {
		out(REQ, 1, CHAT);
		out(END, 1);
		const reader = new FrameReader((type) => {
			if (type === RES) setTimeout(() => out(ABORT, 1), 100);
		});
		process.stdin.on("data", (chunk) => reader.push(chunk));
		keep();
	} else if (name === "refused-body") {
		out(REQ, 1, { method: "GET", path: "/nope", headers: {} });
		out(BODY, 1, "xxxx");
		out(BODY, 1, "yyyy");
		out(END, 1);
		out(REQ, 2, CHAT);
		out(END, 2);
		keep();
	}
	if (name !== "refused-no-read") process.stdin.resume();
}

/**
 * What a case must show: a name, the host's extra environment, and the bound it has to stay inside.
 * @type {Record<string, {env?: Record<string, string>, ok: (r: any) => string|null}>}
 */
const cases = {
	"end-flood": {
		env: { RELAY_MAX_REQUESTS: "1" },
		ok: (r) => (r.upstream > 1 ? `${r.upstream} upstream requests with a cap of 1` : r.exit === null ? "the relay kept running" : null)
	},
	"id-reuse": {
		env: { RELAY_MAX_CONCURRENT: "2" },
		ok: (r) => (r.peak > 2 ? `${r.peak} upstream requests at once with a cap of 2` : null)
	},
	"zero-body": { ok: (r) => (r.runaway ? `ran away: ${r.runaway}` : r.exit === null ? "the relay was still running" : null) },
	"refused-no-read": { ok: (r) => (r.runaway ? `ran away: ${r.runaway}` : r.exit === null ? "the relay was still running" : null) },
	"long-path": { ok: (r) => (r.runaway ? `ran away: ${r.runaway}` : r.logBytes > 1024 * 1024 ? `log grew to ${r.logBytes} bytes` : null) },
	"long-path-small": { ok: (r) => (r.logBytes > 64 * 1024 ? `log grew to ${r.logBytes} bytes for 30 refusals` : null) },
	"stderr-escape": {
		ok: (r) =>
			/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(r.stderr) // eslint-disable-line no-control-regex
				? "raw control characters reached the host's stderr"
				: r.stderr
							.split("\n")
							.filter(Boolean)
							.some((line) => !line.startsWith("pod: ") && !line.startsWith("relay-host: "))
					? "a stderr line without the pod prefix"
					: null
	},
	"unknown-id-abort": { ok: (r) => (r.exit === null ? "an abort for an unknown id did not end the relay" : null) },
	"body-after-end": {
		ok: (r) => (r.upstream > 1 ? "more than one upstream request" : r.exit === null ? "a body frame after END did not end the relay" : null)
	},
	"unknown-frame": { ok: (r) => (r.exit === null ? "an unknown frame type did not end the relay" : null) },
	"bad-head": {
		ok: (r) =>
			r.upstream ? "a malformed head started an upstream request" : r.exit === null ? "a malformed head did not end the relay" : null
	},
	good: {
		ok: (r) => (r.upstream === 1 && r.exit === null ? null : `positive case broke: ${r.upstream} upstream request(s), exit ${r.exit}`)
	},
	"late-abort": {
		ok: (r) => (r.upstream === 1 && r.exit === null ? null : `positive case broke: ${r.upstream} upstream request(s), exit ${r.exit}`)
	},
	"refused-body": {
		ok: (r) => (r.upstream === 1 && r.exit === null ? null : `positive case broke: ${r.upstream} upstream request(s), exit ${r.exit}`)
	}
};

/**
 * Run the selected cases and print one line each.
 * @returns {Promise<void>} Resolves after setting the exit code.
 */
async function main() {
	const wanted = process.argv.slice(2).filter((one) => cases[one]);
	const hostFile = path.resolve(process.env.RELAY_HOST ?? path.join(path.dirname(here), "relay-host.mjs"));
	const seconds = Number(process.env.CASE_SECONDS ?? 8);
	const scratch = path.join(dir, "relay-hostile", String(process.pid));
	fs.mkdirSync(scratch, { recursive: true });
	let broken = 0;
	for (const name of wanted.length ? wanted : Object.keys(cases)) {
		const result = await run(name, hostFile, seconds, scratch);
		// Bounds every case shares: the host stays small and its log stays small.
		const problem =
			cases[name].ok(result) ??
			(result.rss > 256 * 1024 ** 2 ? `host memory reached ${Math.round(result.rss / 1048576)} MB` : null) ??
			(result.logBytes > 1024 * 1024 ? `log grew to ${result.logBytes} bytes` : null);
		if (problem) broken += 1;
		console.log(
			`${problem ? "BROKEN" : "ok    "} ${name.padEnd(16)} upstream=${result.upstream} peak=${result.peak} hostPeakRssMB=${Math.round(result.rss / 1048576)} logBytes=${result.logBytes} exit=${result.exit} ms=${result.ms}${result.runaway ? ` RUNAWAY(${result.runaway})` : ""}${problem ? ` :: ${problem}` : ""}`
		);
	}
	fs.rmSync(scratch, { recursive: true, force: true });
	process.exitCode = broken;
}

/**
 * Run one case.
 * @param {string} name - Case name.
 * @param {string} hostFile - The host half to test.
 * @param {number} seconds - Longest it runs.
 * @param {string} scratch - Folder for the log.
 * @returns {Promise<any>} What was measured.
 */
function run(name, hostFile, seconds, scratch) {
	return new Promise((resolve) => {
		const state = { upstream: 0, peak: 0, live: 0 };
		const server = http.createServer((req, res) => {
			state.upstream += 1;
			state.live += 1;
			state.peak = Math.max(state.peak, state.live);
			req.resume();
			const timer = setTimeout(() => res.end("{}"), 1500);
			res.on("close", () => {
				clearTimeout(timer);
				state.live -= 1;
			});
		});
		server.listen(0, "127.0.0.1", () => {
			const logFile = path.join(scratch, `${name}.log`);
			const begun = Date.now();
			const host = spawn(process.execPath, [hostFile, "--", process.execPath, here, "--pod", name], {
				env: {
					PATH: process.env.PATH,
					RELAY_UPSTREAM: `http://127.0.0.1:${server.address().port}`,
					RELAY_LOG: logFile,
					RELAY_MAX_SECONDS: "60",
					...cases[name].env
				},
				stdio: ["ignore", "ignore", "pipe"]
			});
			let stderr = "";
			host.stderr.on("data", (chunk) => {
				if (stderr.length < 1_000_000) stderr += chunk.toString("latin1");
			});
			let exit = null;
			let rss = 0;
			let runaway = "";
			let finished = false;
			const size = () => (fs.existsSync(logFile) ? fs.statSync(logFile).size : 0);
			const finish = () => {
				clearInterval(sampler);
				clearTimeout(limit);
				const stoppedOnItsOwn = exit; // null: it was still running when the case ended
				finished = true;
				try {
					process.kill(host.pid, "SIGKILL");
				} catch {
					// already gone
				}
				server.closeAllConnections();
				server.close();
				const logBytes = size();
				setTimeout(() => resolve({ ...state, rss, exit: stoppedOnItsOwn, logBytes, stderr, runaway, ms: Date.now() - begun }), 100);
			};
			host.on("exit", (code, signal) => {
				if (!finished) exit = code ?? signal;
			});
			const sampler = setInterval(() => {
				try {
					const match = /VmRSS:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${host.pid}/status`, "utf8"));
					if (match) rss = Math.max(rss, Number(match[1]) * 1024);
				} catch {
					// the host is gone
				}
				if (rss > 1.5 * 1024 ** 3) runaway = `host memory ${Math.round(rss / 1048576)} MB`;
				else if (size() > 512 * 1024 ** 2) runaway = `log ${Math.round(size() / 1048576)} MB`;
				if (runaway || (exit !== null && Date.now() - begun > 500)) finish();
			}, 50);
			// The positive cases only have to still be running (and have made their request) after a few seconds.
			const limit = setTimeout(finish, (["good", "late-abort", "refused-body"].includes(name) ? 3 : seconds) * 1000);
		});
	});
}

if (!podMode) await main();
