/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/interactive.mjs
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
 * @fileoverview Drives the INTERACTIVE Claude Code UI (no `-p`) through the translator: a scripted session of 30+ turns in a detached tmux
 * session, then checks on what happened, one PASS / FAIL / NOT EXERCISED line each (the exit code is the number of failed checks). Issue #63.
 *
 * What it starts (all on 127.0.0.1, nothing else is contacted): the translator, a logging proxy between Claude Code and the translator
 * (`client.jsonl`), a logging proxy between the translator and the upstream (`upstream.jsonl`) and, by default, `fake-vllm.mjs` as the upstream.
 * `UPSTREAM=<url>` uses a real vLLM instead (an `http://host:port` URL; for a vLLM that only another machine can reach, point it at the pod half
 * of the relay, see `relay-host.mjs`). Turn completion comes from Claude Code hooks (written to `hooks.jsonl`), the session transcript and the
 * proxy logs, never from fixed sleeps. Pane captures go to `logs/interactive/panes/`. Every run has its own folder `E2E_DIR/interactive/run-*`.
 *
 * Claude Code runs with the isolated environment of `claude-env.mjs`, in a scratch home and a scratch project (a git repository), inside a
 * box (`sandbox.mjs`): read-only system and install folders, read-write only the scratch folders, no real home, no checkout, no ssh agent,
 * no view of the harness's logs, processes, ports or tmux socket, and a network of its own whose only way out is a relay to the translator. The
 * box is bubblewrap where that works and an `unshare` box where it does not (a `k3s-test --userns` pod); `E2E_BOX=bwrap|unshare` picks one. A
 * check that runs before the first turn proves from inside the box what it cannot reach. The box is on by default, the run stops with a clear
 * message when neither works, and it is mandatory when the upstream is behind a relay. `E2E_NO_SANDBOX=1` turns it off (never with a relay),
 * prints a warning, and runs Claude Code as the current Unix user with `--dangerously-skip-permissions`: never use that on a shared machine.
 *
 *   node tools/e2e/interactive.mjs                                   # fake upstream
 *   UPSTREAM=http://<vllm-host>:8000 MODEL=<served model> node tools/e2e/interactive.mjs
 *
 * Environment: `UPSTREAM` (`fake` by default, or an `http://host:port` base URL), `MODEL` (served model name, default qwen3-1.7b), `PORT`
 * (translator), `FRONT_PORT` (proxy in front of the translator), `BACK_PORT` (proxy behind it), `FAKE_PORT` (each a free port picked for you
 * unless set; a port that is taken stops the run), `CLAUDE_BIN` (default `claude`; a path is made absolute), `AUTO_COMPACT_WINDOW` (tokens, at least
 * 100000, default 100000), `TURN_TIMEOUT` (seconds per turn, default 300), `MIN_TURNS` (default 30), `TRANSLATOR_BIN` (the translator's entry file, default `src/bin/llm-translator.mjs`; a patched copy proves a check can fail), `ESC_AFTER` (seconds of visible answer
 * before Esc, default 3), `ESC_WITHIN` (seconds the abort must reach the upstream, default 10), `GROW_MAX` (most large-file turns while waiting
 * for auto-compaction, default 10, at most 10), `MAX_REQUESTS` (chat requests to the upstream before the session is stopped, default 600),
 * `MAX_SECONDS` (run time before the session is stopped, default 2700; a pod's own `--timeout` must also cover installing and reporting, so make it at least 600 more), `RUN_DIR` (the run's folder, which must not exist; for a fake that runs elsewhere and needs to know the project path), `UPSTREAM_WAIT` (seconds to wait for the upstream to answer, default 60),
 * `CLAUDE_EXTRA_ENV` (space-separated `NAME=value` for Claude Code), `TRANSLATOR_ARGS` (extra translator arguments), `PRINT_PANES` (set to print
 * key pane captures), `E2E_DIR`. Fault injection, to prove the checks can fail: `FAKE_FAULT` and `FAKE_REASONING` (see fake-vllm.mjs),
 * `PROXY_IGNORE_CLOSE` and `PROXY_FAIL` (see log-proxy.mjs), `E2E_FAULT_DELETE=translator,client,debug` (remove a log before the checks), `UPSTREAM_LOG` (the fake's own log when it runs behind a relay, so the Esc check can see its connection close), `RESUME_MODE=new` (start a fresh session instead of resuming), `ESC_ON=first-byte`
 * (press Esc at the first byte even when only reasoning has streamed) and `SANDBOX_FAULT=home|repo|net` (open one hole in the box).
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dir } from "./paths.mjs";
import { claudeEnv } from "./claude-env.mjs";
import { seed, prompts, bigFiles } from "./interactive-script.mjs";
import { resolveClaude, chooseBox, boxCommand, boxPath, relaySource, probeSource, problems, canary, publicTarget } from "./sandbox.mjs";
import {
	Tmux,
	Feed,
	sleep,
	until,
	parseHook,
	parseProxy,
	requestsOf,
	inFlight,
	overlap,
	overlapBetween,
	matchOwn,
	readRows,
	blocks,
	trouble,
	patternsFrom,
	selfTest
} from "./interactive-lib.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const env = (name, fallback) => process.env[name] ?? fallback;
const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const stopping = { value: false };

/**
 * Stop before anything was started, with a message that says what to change.
 * @param {string} message - What is wrong.
 * @returns {never}
 */
function refuse(message) {
	console.log(`!! ${message}`);
	process.exit(2);
}

// ---- Configuration, checked before anything starts.
/**
 * Read a whole-number setting; anything else stops the run before it starts.
 * @param {string} name - Environment variable.
 * @param {number} fallback - Default.
 * @param {number} min - Smallest accepted.
 * @param {number} max - Largest accepted.
 * @returns {number} The value.
 */
function whole(name, fallback, min, max) {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min || value > max) refuse(`${name} must be a whole number from ${min} to ${max}`);
	return value;
}
const cfg = {
	upstream: env("UPSTREAM", "fake"),
	model: env("MODEL", "qwen3-1.7b"),
	claudeBin: env("CLAUDE_BIN", "claude"),
	window: String(whole("AUTO_COMPACT_WINDOW", 100000, 100000, 100_000_000)),
	turn: whole("TURN_TIMEOUT", 300, 1, 86400) * 1000,
	minTurns: whole("MIN_TURNS", 30, 1, 1000),
	escAfter: whole("ESC_AFTER", 3, 0, 600) * 1000,
	escWithin: whole("ESC_WITHIN", 10, 1, 600) * 1000,
	growMax: whole("GROW_MAX", bigFiles, 1, bigFiles),
	maxRequests: whole("MAX_REQUESTS", 600, 1, 1_000_000),
	maxMs: whole("MAX_SECONDS", 2700, 1, 86400) * 1000,
	upstreamWait: whole("UPSTREAM_WAIT", 60, 1, 3600) * 1000
};
const isFake = cfg.upstream === "fake";

const sandboxOn = env("E2E_NO_SANDBOX", "") !== "1";
const escOnFirstByte = env("ESC_ON", "") === "first-byte";
let upstreamUrl = null;
if (!isFake) {
	try {
		upstreamUrl = new URL(cfg.upstream);
	} catch {
		refuse(`UPSTREAM "${cfg.upstream}" is not a URL; use http://<host>:<port>`);
	}
	if (upstreamUrl.protocol !== "http:") refuse("UPSTREAM must be an http:// URL; https is not supported by the log proxy");
	if ((upstreamUrl.pathname !== "/" && upstreamUrl.pathname !== "") || upstreamUrl.search) {
		refuse("UPSTREAM must be just http://<host>:<port>, without a path prefix (the proxy forwards the translator's paths as they are)");
	}
}
for (const name of ["PORT", "FRONT_PORT", "BACK_PORT", "FAKE_PORT"]) whole(name, 0, 1, 65535);
let claude;
try {
	claude = resolveClaude(cfg.claudeBin);
} catch (error) {
	refuse(error.message);
}
/** @type {"bwrap"|"unshare"|null} */
let boxMode = null;
if (sandboxOn) {
	const choice = chooseBox(env("E2E_BOX", ""));
	if (!choice.mode) {
		refuse(
			`no box can be built here: ${choice.notes.join("; ")}. Claude Code runs in a box (bubblewrap, or unshare in a k3s-test pod started with --userns). Fix that; E2E_NO_SANDBOX=1 only on a machine that is yours alone, never when the upstream is behind a relay.`
		);
	}
	boxMode = choice.mode;
	console.log(`INFO box: ${boxMode}${choice.notes.length ? ` (the other one is not available: ${choice.notes.join("; ")})` : ""}`);
} else {
	console.log(
		"WARN E2E_NO_SANDBOX=1: Claude Code runs as your Unix user with --dangerously-skip-permissions, so its shell can read and write everything you can, and, in a pod, reach the relay port (and so the model server behind it), the harness logs and processes, and the public internet. Never do this on a shared machine, and never with a relay."
	);
}
selfTest();

/**
 * Find free loopback ports (all held at once so they differ), or check the ones asked for.
 * @param {string[]} names - Config names.
 * @returns {Promise<Record<string, number>>} Ports by name.
 */
async function pickPorts(names) {
	const wanted = { port: env("PORT", ""), front: env("FRONT_PORT", ""), back: env("BACK_PORT", ""), fake: env("FAKE_PORT", "") };
	const servers = [];
	const ports = {};
	try {
		for (const name of names) {
			const server = net.createServer();
			await new Promise((resolve, reject) => {
				server.once("error", (error) =>
					reject(new Error(wanted[name] ? `port ${wanted[name]} (${name}) is already in use: ${error.code}` : String(error)))
				);
				server.listen(Number(wanted[name] || 0), "127.0.0.1", resolve);
			});
			servers.push(server);
			ports[name] = server.address().port;
		}
	} catch (error) {
		refuse(error.message);
	} finally {
		await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
	}
	return ports;
}
const ports = await pickPorts(isFake ? ["port", "front", "back", "fake"] : ["port", "front", "back"]);
Object.assign(cfg, { port: ports.port, front: ports.front, back: ports.back, fake: ports.fake });

// ---- This run's folders. Every run has its own; an earlier run is never touched.
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const root = env("RUN_DIR", "") ? path.resolve(env("RUN_DIR", "")) : path.join(dir, "interactive", `run-${stamp}-${process.pid}`);
if (fs.existsSync(root)) refuse(`${root} already exists; every run needs a folder of its own (RUN_DIR)`);
const home = path.join(root, "cc-home");
const work = path.join(root, "cc-work");
const logs = path.join(root, "logs");
const shared = path.join(logs, "box"); // hooks and debug logs: the one log folder the box may write
const socketDir = path.join(root, "box-socket");
const panes = path.join(logs, "interactive", "panes");
// The log the upstream itself writes (the fake's `fake.jsonl`; `UPSTREAM_LOG` names one for a fake behind a relay). A real vLLM has none.
const upstreamOwnLog = isFake ? path.join(logs, "fake.jsonl") : env("UPSTREAM_LOG", "");
for (const folder of [home, work, panes, shared, socketDir]) fs.mkdirSync(folder, { recursive: true });
seed(work);
const git = spawnSync("git", ["init", "-q"], { cwd: work, encoding: "utf8" });
if (git.status !== 0) refuse(`git init in the scratch project failed: ${git.stderr || git.error}`);
fs.writeFileSync(path.join(socketDir, "relay.mjs"), relaySource);
fs.writeFileSync(path.join(socketDir, "probe.mjs"), probeSource);

// ---- Claude Code's own configuration: skip the first-run screens, and write every hook event to hooks.jsonl.
fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
fs.writeFileSync(
	path.join(home, ".claude.json"),
	JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", projects: { [work]: { hasTrustDialogAccepted: true } } })
);
const hookEvents = [
	"UserPromptSubmit",
	"Stop",
	"StopFailure",
	"SessionStart",
	"SessionEnd",
	"PreCompact",
	"PostCompact",
	"SubagentStart",
	"SubagentStop",
	"Notification"
];
const hookFile = path.join(shared, "hooks.jsonl");
fs.writeFileSync(hookFile, "");
// One locked write per event: hooks of two subagents start at the same moment, and unlocked writes in pieces interleave and lose events.
const hook = {
	type: "command",
	command: `ms=$(date +%s%3N); data=$(cat); { flock 9; printf '%s %s\\n' "$ms" "$data" >&9; } 9>>${quote(hookFile)}`
};
fs.writeFileSync(
	path.join(home, ".claude", "settings.json"),
	JSON.stringify({
		skipDangerousModePermissionPrompt: true,
		hooks: Object.fromEntries(hookEvents.map((name) => [name, [{ hooks: [hook] }]]))
	})
);

// ---- Processes. Each gets an explicit environment, never the caller's.
const children = [];
let dying = null;
/**
 * Start a helper process whose output goes to `logs/<name>.out`; one that exits while the run is going aborts the run.
 * @param {string} name - Name.
 * @param {string[]} args - `node` arguments.
 * @param {Record<string, string>} extra - Extra environment.
 * @returns {void}
 */
function start(name, args, extra = {}) {
	if (stopping.value) return;
	const out = fs.openSync(path.join(logs, `${name}.out`), "a");
	const child = spawn("node", args, {
		cwd: repo,
		env: { PATH: process.env.PATH ?? "", HOME: root, E2E_DIR: root, ...extra },
		stdio: ["ignore", out, out]
	});
	child.once("exit", (code, signal) => {
		if (!stopping.value) abort(`${name} exited early (${signal ?? `code ${code}`}); see ${path.join(logs, `${name}.out`)}`);
	});
	children.push({ name, child });
}

/**
 * Stop every helper process by its own handle (never by pattern).
 * @returns {Promise<void>}
 */
async function stopAll() {
	for (const { child } of children) child.kill("SIGTERM");
	await Promise.race([
		Promise.all(children.map(({ child }) => (child.exitCode === null ? new Promise((resolve) => child.once("exit", resolve)) : null))),
		sleep(5000)
	]);
	for (const { child } of children) if (child.exitCode === null) child.kill("SIGKILL");
}

const tmux = new Tmux(`llmt-e2e-${process.pid}`, {
	PATH: process.env.PATH ?? "",
	TERM: "xterm-256color",
	LANG: process.env.LANG ?? "C.UTF-8"
});
let torn = null;
/**
 * The one teardown: nothing new starts, then the tmux server (and with it Claude Code and its box) and every helper stop. Safe to call twice.
 * @returns {Promise<void>}
 */
function teardown() {
	stopping.value = true;
	torn ??= (async () => {
		tmux.kill();
		await stopAll();
	})();
	return torn;
}

/**
 * Print what went wrong, tear everything down and exit non-zero.
 * @param {string} message - Message.
 * @returns {void}
 */
function abort(message) {
	if (dying) return;
	dying = message;
	console.log(`!! ${message}`);
	teardown().finally(() => process.exit(1));
}
for (const [signal, code] of [
	["SIGINT", 130],
	["SIGTERM", 143],
	["SIGHUP", 129]
]) {
	process.on(signal, () => {
		console.log(`!! ${signal}: stopping`);
		teardown().finally(() => process.exit(code));
	});
}
process.on("uncaughtException", (error) => abort(`uncaught exception: ${error.stack ?? error}`));
process.on("unhandledRejection", (error) => abort(`unhandled rejection: ${error?.stack ?? error}`));
// The last resort, synchronous: nothing may be left behind even when the process is leaving some other way.
process.on("exit", () => {
	tmux.kill();
	for (const { child } of children) if (child.exitCode === null) child.kill("SIGKILL");
});

/**
 * Wait until a port answers `/v1/models`.
 * @param {number} port - Port.
 * @param {string} what - Name for the error.
 * @returns {Promise<void>}
 */
const ready = (port, what) =>
	until(
		async () =>
			fetch(`http://127.0.0.1:${port}/v1/models`).then(
				(r) => r.ok,
				() => false
			),
		30_000,
		`${what} on port ${port}`,
		500
	);

const hooks = new Feed(hookFile, parseHook);
const front = new Feed(path.join(logs, "client.jsonl"), parseProxy);
const back = new Feed(path.join(logs, "upstream.jsonl"), parseProxy);
let activity = Date.now();
const facts = {
	fillers: [],
	grown: 0,
	esc: null,
	sessionId: null,
	resumeEvent: null,
	capped: null,
	relayed: false,
	version: "unknown",
	sandbox: null
};
const started = Date.now();
/**
 * Read every log; remembers when anything last happened. Throws once a cap stopped the run, so every wait ends.
 * @param {boolean} [ignoreCap] - Do not throw (used while winding down).
 * @returns {void}
 */
function poll(ignoreCap = false) {
	if (hooks.poll() + front.poll() + back.poll() > 0) activity = Date.now();
	if (facts.capped && !ignoreCap) throw new Error(`the run was stopped: ${facts.capped}`);
}
const chatRequests = () =>
	requestsOf(back.items).filter((r) => /\/chat\/completions$|\/v1\/messages$/.test(String(r.req.url).split("?")[0]));
const watchdog = setInterval(() => {
	poll(true);
	const used = chatRequests().length;
	if (!facts.capped && used > cfg.maxRequests)
		facts.capped = `more than ${cfg.maxRequests} chat requests reached the upstream (MAX_REQUESTS)`;
	if (!facts.capped && Date.now() - started > cfg.maxMs) facts.capped = `the run took more than ${cfg.maxMs / 1000} s (MAX_SECONDS)`;
	if (facts.capped && tmux.alive()) {
		console.log(`!! ${facts.capped}; stopping the session`);
		tmux.kill();
	}
}, 1000);
watchdog.unref();

// ---- Session helpers.
const turns = [];
const note = (text) => console.log(`.. ${text}`);
const claudeArgs = (extra) => [
	"--dangerously-skip-permissions",
	"--debug-file",
	path.join(shared, `debug-${debugFiles.length + 1}.log`),
	...extra
];
const debugFiles = [];
const extraEnv = Object.fromEntries(
	String(env("CLAUDE_EXTRA_ENV", ""))
		.split(/\s+/)
		.filter(Boolean)
		.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])
);

/**
 * The command that runs Claude Code (or anything else in the same environment): inside the bubblewrap box, or with `env -i` when the box
 * was switched off.
 * @param {string} program - Absolute program path.
 * @param {string[]} args - Its arguments.
 * @param {Record<string, string>} [more] - More environment (the probe's inputs).
 * @param {string} [shell] - A shell snippet to run first in the box (the in-box relay).
 * @returns {string[]} argv for `spawn` (`[command, ...args]`).
 */
function wrap(program, args, more = {}, shell = "node /run/box/relay.mjs &") {
	const variables = claudeEnv({
		home,
		port: cfg.front,
		model: cfg.model,
		extra: {
			TERM: "xterm-256color",
			CLAUDE_CODE_AUTO_COMPACT_WINDOW: cfg.window,
			...(sandboxOn ? { PATH: boxPath(), BOX_PORT: String(cfg.front), BOX_SOCKET: "/run/box/front.sock" } : {}),
			...extraEnv,
			...more
		}
	});
	if (!sandboxOn) return ["env", "-i", ...Object.entries(variables).map(([name, value]) => `${name}=${value}`), program, ...args];
	return boxCommand(boxMode, {
		home,
		work,
		shared,
		socketDir,
		claude,
		repo,
		env: variables,
		fault: env("SANDBOX_FAULT", ""),
		shell,
		program,
		args
	});
}

/**
 * Start Claude Code in tmux and wait until its first `SessionStart` hook.
 * @param {string[]} extra - Extra arguments (`--resume <id>`).
 * @returns {Promise<any>} The `SessionStart` event.
 */
async function startClaude(extra = []) {
	if (stopping.value) throw new Error("the run is stopping");
	const mark = hooks.items.length;
	const args = claudeArgs(extra);
	debugFiles.push(args[2]);
	tmux.start(`exec ${wrap(claude.exe, args).map(quote).join(" ")}`, work);
	const event = await until(
		() => (poll(), hooks.items.slice(mark).find((e) => e.hook_event_name === "SessionStart")),
		60_000,
		"Claude Code's SessionStart hook"
	);
	await screenStable();
	return event;
}

/** @returns {string} The text on the last input line of the screen (what is typed in the prompt box). */
function inputLine() {
	const lines = tmux
		.capture()
		.split("\n")
		.filter((line) => line.includes("❯"));
	return (lines.at(-1) ?? "")
		.replace(/^[^❯]*❯/, "")
		.replace(/[│\s]+$/, "")
		.trim();
}

/**
 * Empty the prompt box (a restored prompt after Esc, or anything left typed) before the next prompt.
 * @returns {Promise<void>}
 */
async function clearInput() {
	for (let attempt = 0; attempt < 5 && inputLine(); attempt += 1) {
		tmux.key("C-u");
		await sleep(300);
	}
	if (inputLine()) throw new Error(`could not empty the prompt box; it holds "${inputLine().slice(0, 60)}"`);
}

/**
 * Wait until the screen stops changing (the UI has drawn its prompt).
 * @returns {Promise<void>}
 */
async function screenStable() {
	let last = "";
	let since = Date.now();
	await until(
		() => {
			const now = tmux.capture();
			if (now !== last) {
				last = now;
				since = Date.now();
			}
			return Date.now() - since > 1200 && now.includes("❯");
		},
		30_000,
		"the prompt to be drawn"
	);
}

/**
 * Save the screen to `panes/<name>.txt`.
 * @param {string} name - File name without extension.
 * @returns {string} The screen.
 */
function savePane(name) {
	const screen = tmux.capture();
	fs.writeFileSync(path.join(panes, `${name}.txt`), screen);
	return screen;
}

/**
 * Save the screen once a second until stopped (streaming display).
 * @param {string} name - File name prefix.
 * @returns {() => void} Stop function.
 */
function watchPane(name) {
	let count = 0;
	const timer = setInterval(() => {
		if (count < 120) savePane(`${name}-${String(++count).padStart(3, "0")}`);
	}, 1000);
	return () => clearInterval(timer);
}

/**
 * Type a line, press Enter (again if the UI did not take it, as for a command menu) and wait for the sign that Claude Code accepted it.
 * @param {string} text - Text.
 * @param {() => any} accepted - Test that is true once the line was taken.
 * @returns {Promise<void>}
 */
async function submit(text, accepted) {
	await clearInput();
	tmux.type(text);
	await until(() => tmux.capture().includes(text.slice(0, 24)), 10_000, "the typed text on screen");
	for (let attempt = 1; ; attempt += 1) {
		tmux.key("Enter");
		try {
			await until(() => (poll(), accepted()), 15_000, `Claude Code to accept "${text.slice(0, 40)}"`);
			return;
		} catch (error) {
			if (attempt >= 3) throw error;
		}
	}
}

/**
 * Type `/exit` and wait for Claude Code to quit (Enter again if a command menu swallowed the first one).
 * @returns {Promise<void>}
 */
async function exitClaude() {
	tmux.type("/exit");
	await sleep(500);
	for (let attempt = 1; ; attempt += 1) {
		tmux.key("Enter");
		try {
			await until(() => !tmux.alive(), 10_000, "Claude Code to exit");
			return;
		} catch (error) {
			if (attempt >= 3) throw error;
		}
	}
}

/** @returns {string} Path of the main transcript of the session. */
const transcriptPath = () => hooks.items.find((e) => e.hook_event_name === "SessionStart")?.transcript_path;
const rows = () => readRows(transcriptPath());
const sinceMark = (mark) => hooks.items.slice(mark.hooks);

/**
 * Whether a turn is over: the last prompt/stop event is a `Stop`, every subagent that started has stopped, nothing is in flight on either
 * proxy and nothing has happened for two seconds. A `StopFailure` ends the wait with an error.
 * @param {{hooks: number}} mark - Where the turn began.
 * @param {boolean} [needStop] - False for commands that end without a `Stop` hook.
 * @returns {boolean} True once settled.
 */
function settled(mark, needStop = true) {
	poll();
	const events = sinceMark(mark);
	if (events.some((e) => e.hook_event_name === "StopFailure"))
		throw new Error(
			`the turn ended with StopFailure: ${JSON.stringify(events.find((e) => e.hook_event_name === "StopFailure")).slice(0, 300)}`
		);
	const permission = events.find(
		(e) => e.hook_event_name === "Notification" && (e.notification_type === "permission_prompt" || /permission/i.test(String(e.message)))
	);
	if (permission) throw new Error(`a permission prompt appeared: ${JSON.stringify(permission).slice(0, 300)}`);
	if (needStop) {
		const last = events.filter((e) => ["Stop", "UserPromptSubmit"].includes(e.hook_event_name)).at(-1);
		if (last?.hook_event_name !== "Stop") return false;
	}
	const started = new Set(events.filter((e) => e.hook_event_name === "SubagentStart").map((e) => e.agent_id));
	const stopped = new Set(events.filter((e) => e.hook_event_name === "SubagentStop").map((e) => e.agent_id));
	if ([...started].some((id) => !stopped.has(id))) return false;
	if (inFlight(front.items).length || inFlight(back.items).length) return false;
	return Date.now() - activity > 2000;
}

/**
 * Run one turn: `go` types and submits, the turn then runs until it settles. The result is recorded in `turns`.
 * @param {string} name - Turn name (the tag or a label).
 * @param {(mark: any) => Promise<any>} go - Does the typing and waits for completion; may return details.
 * @returns {Promise<boolean>} Whether the turn completed.
 */
async function turn(name, go) {
	poll();
	const mark = { hooks: hooks.items.length, rows: rows().length, at: Date.now() };
	const entry = { name, startedAt: mark.at, mark };
	turns.push(entry);
	try {
		entry.detail = await go(mark);
		entry.ok = true;
	} catch (error) {
		entry.ok = false;
		entry.error = String(error.message ?? error);
		savePane(`FAILED-${name}`);
	}
	entry.endedAt = Date.now();
	entry.rowsFrom = mark.rows;
	entry.rowsTo = rows().length;
	savePane(`turn-${String(turns.length).padStart(2, "0")}-${name.replace(/\W+/g, "_")}`);
	note(
		`${String(turns.length).padStart(2, "0")} ${name} ${entry.ok ? "ok" : `FAILED: ${entry.error}`} (${((entry.endedAt - entry.startedAt) / 1000).toFixed(1)} s)`
	);
	return entry.ok;
}

/**
 * A normal prompt: typed, accepted (its `UserPromptSubmit` hook), then run to the end.
 * @param {string} tag - Prompt tag from interactive-script.mjs.
 * @param {() => void} [around] - Optional starter of a pane watcher; its return value stops it.
 * @returns {Promise<boolean>} Whether it completed.
 */
const prompt = (tag, around) =>
	turn(tag, async (mark) => {
		const stop = around?.();
		try {
			await submit(prompts[tag], () =>
				sinceMark(mark).some((e) => e.hook_event_name === "UserPromptSubmit" && String(e.prompt).includes(`[${tag}]`))
			);
			await until(() => settled(mark), cfg.turn, `turn ${tag} to settle`);
		} finally {
			stop?.();
		}
	});

// ---- Start the stack.
/** Ends the run (non-zero) when something needed before the session cannot be had. */
const fatal = (message) => {
	abort(message);
	throw new Error(message);
};
/**
 * Run a command to the end.
 * @param {string[]} argv - Command and arguments.
 * @param {number} timeout - Milliseconds.
 * @returns {import("node:child_process").SpawnSyncReturns<string>} Result.
 */
const runIn = (argv, timeout) => spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout, env: { PATH: process.env.PATH ?? "" } });

try {
	const fakeEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("FAKE_")));
	if (isFake) {
		start("fake", ["tools/e2e/fake-vllm.mjs"], {
			FAKE_VERSION: "0.1.dev21830",
			FAKE_REASONING: "6:500",
			...fakeEnv,
			FAKE_PORT: String(cfg.fake)
		});
	}
	const proxyFault = (names) =>
		Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
	start("back-proxy", ["tools/e2e/log-proxy.mjs"], {
		LISTEN: String(cfg.back),
		TARGET: isFake ? String(cfg.fake) : upstreamUrl.origin,
		LOG: "upstream",
		...proxyFault(["PROXY_IGNORE_CLOSE", "PROXY_FAIL"])
	});
	// The upstream must answer (and serve the model) before anything else starts. A relay may still be coming up: wait, with a deadline.
	const origin = isFake ? `http://127.0.0.1:${cfg.fake}` : upstreamUrl.origin;
	const models = await until(
		() =>
			fetch(`${origin}/v1/models`, { signal: AbortSignal.timeout(5000) }).then(
				(r) => (r.ok ? r.json().catch(() => false) : false),
				() => false
			),
		cfg.upstreamWait,
		`the upstream to answer /v1/models (UPSTREAM_WAIT=${cfg.upstreamWait / 1000} s)`,
		500
	);
	const served = (models.data ?? []).map((m) => m.id);
	if (!served.includes(cfg.model))
		fatal(`the upstream does not serve the model "${cfg.model}"; it serves: ${served.join(", ") || "nothing"}. Set MODEL.`);
	if (!isFake) {
		const relay = await fetch(`${origin}/__relay/status`, { signal: AbortSignal.timeout(5000) }).then(
			(r) => (r.ok ? r.json().catch(() => null) : null),
			() => null
		);
		facts.relayed = relay?.up === true;
		if (facts.relayed && !boxMode)
			fatal(
				"the upstream is behind a relay, so Claude Code must run in the box (E2E_NO_SANDBOX=1 would let its shell reach the relay port, and the model server behind it)"
			);
	}
	start("translator", [
		"--conditions=llm-translator-dev",
		env("TRANSLATOR_BIN", "src/bin/llm-translator.mjs"),
		"--upstream",
		`http://127.0.0.1:${cfg.back}`,
		"--port",
		String(cfg.port),
		"--logs",
		path.join(logs, "translator.jsonl"),
		...String(env("TRANSLATOR_ARGS", "")).split(/\s+/).filter(Boolean)
	]);
	start("front-proxy", ["tools/e2e/log-proxy.mjs"], {
		LISTEN: String(cfg.front),
		LISTEN_SOCKET: path.join(socketDir, "front.sock"),
		TARGET: String(cfg.port),
		LOG: "client",
		...proxyFault(["PROXY_FAIL", "PROXY_STREAM_ERROR"])
	});
	await ready(cfg.port, "the translator");
	await ready(cfg.front, "the client-side proxy");
	console.log(
		`.. stack up: ${isFake ? "fake upstream" : `upstream${facts.relayed ? " (through the relay)" : ""}`}, translator :${cfg.port}, proxies :${cfg.front} (client) and :${cfg.back} (upstream), run folder ${root}`
	);

	// ---- Claude Code's version, and the box.
	const versionRun = runIn(wrap(claude.exe, ["--version"], {}, "true;"), 60_000);
	facts.version = String(versionRun.stdout ?? "").trim() || "unknown";
	console.log(`INFO Claude Code version: ${facts.version}`);
	if (!facts.version.includes(patternsFrom)) {
		console.log(
			`WARN Claude Code is not ${patternsFrom}, the version the debug-log patterns were captured from; their wording may have changed (the request checks do not depend on it)`
		);
	}
	if (sandboxOn) {
		const door = await canary();
		const outside = await publicTarget();
		try {
			const run = runIn(
				wrap(
					"node",
					["/run/box/probe.mjs"],
					{
						PROBE_HOME: os.homedir(),
						PROBE_REPO: repo,
						PROBE_WORK: work,
						PROBE_CANARY: door.address ?? "",
						PROBE_PUBLIC: outside ?? "",
						PROBE_PORTS: [
							cfg.port,
							cfg.back,
							cfg.fake,
							upstreamUrl && ["127.0.0.1", "localhost"].includes(upstreamUrl.hostname) ? upstreamUrl.port : null
						]
							.filter(Boolean)
							.join(","),
						PROBE_LOG: path.join(logs, "client.jsonl"),
						PROBE_TMUX: path.join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid()}`, tmux.socket)
					},
					"node /run/box/relay.mjs &"
				),
				90_000
			);
			let seen = null;
			try {
				seen = JSON.parse(String(run.stdout).trim().split("\n").at(-1));
			} catch {
				// reported below
			}
			facts.sandbox = seen
				? { problems: problems(seen), seen }
				: { problems: [`the probe printed no result (${String(run.stderr).trim().slice(0, 200) || `exit ${run.status}`})`], seen: null };
			facts.sandbox.canary = door.address ? "tried" : "no non-loopback interface on this machine";
			facts.sandbox.public = outside ? "tried" : "no public address was reachable from outside the box either";
		} finally {
			door.close();
		}
	}
	if (facts.sandbox?.problems.length) {
		console.log(
			`FAIL the box is closed: from inside it, the real home, the checkout and the network are unreachable ${facts.sandbox.problems.join("; ")}`
		);
		console.log("0/1 checks passed, 0 not exercised, 1 failed; the session was not started because the box would not isolate it");
		await teardown();
		process.exit(1);
	}

	// ---- The session.
	const firstEvent = await startClaude();
	facts.sessionId = firstEvent.session_id;
	console.log(`.. Claude Code is up, session ${facts.sessionId}`);

	// ---- The script. A turn that fails ends the script; the checks then report what was reached.
	const plain = ["t01", "t02", "t03", "t04", "t05", "t06", "t07", "t08"];
	let alive = true;
	for (const tag of plain) if (alive) alive = await prompt(tag);
	if (alive) alive = await prompt("t09"); // a custom slash command, expanded into a model prompt
	if (alive) {
		alive = await turn("context", async (mark) => {
			await submit("/context", () =>
				rows()
					.slice(mark.rows)
					.some((r) => r.subtype === "local_command" && String(r.content).includes("<command-name>/context"))
			);
			await until(
				() => (
					poll(),
					rows()
						.slice(mark.rows)
						.some((r) => r.subtype === "local_command" && String(r.content).includes("<local-command-stdout>")) &&
						Date.now() - activity > 2000
				),
				cfg.turn,
				"the /context output"
			);
		});
	}
	if (alive) alive = await prompt("t11", () => watchPane("subagents")); // two subagents at once
	for (let at = 1; at <= 6 && alive; at += 1) {
		const tag = `f${String(at).padStart(2, "0")}`;
		facts.fillers.push(tag);
		alive = await prompt(tag);
	}
	if (alive) {
		alive = await turn("compact", async (mark) => {
			await submit("/compact", () => sinceMark(mark).some((e) => e.hook_event_name === "PreCompact"));
			await until(
				() => (poll(), sinceMark(mark).some((e) => e.hook_event_name === "PostCompact") && Date.now() - activity > 2000),
				cfg.turn,
				"PostCompact of /compact"
			);
		});
	}
	if (alive) alive = await prompt("t13");
	for (let at = 7; at <= 12 && alive; at += 1) {
		const tag = `f${String(at).padStart(2, "0")}`;
		facts.fillers.push(tag);
		alive = await prompt(tag);
	}
	// Grow the context with large files until Claude Code compacts on its own.
	for (let at = 1; at <= cfg.growMax && alive; at += 1) {
		alive = await prompt(`g${at}`);
		facts.grown = at;
		poll();
		if (hooks.items.some((e) => e.hook_event_name === "PreCompact" && e.trigger === "auto")) break;
	}
	if (alive) {
		const seen = hooks.items.some((e) => e.hook_event_name === "PostCompact" && e.trigger === "auto");
		if (!seen)
			await until(
				() => (poll(), hooks.items.some((e) => e.hook_event_name === "PostCompact" && e.trigger === "auto")),
				5000,
				"auto-compaction"
			).catch(() => {});
		alive = await prompt("t20");
	}
	// Esc in the middle of a stream. With a thinking model the answer starts with reasoning only; Esc then restores the prompt instead of
	// interrupting a reply, so Esc waits for visible answer content (ESC_ON=first-byte presses it at the first byte, as the first version did).
	if (alive) {
		alive = await turn("t21-esc", async (mark) => {
			const stopWatch = watchPane("esc");
			try {
				await submit(prompts.t21, () =>
					sinceMark(mark).some((e) => e.hook_event_name === "UserPromptSubmit" && String(e.prompt).includes("[t21]"))
				);
				const mine = () => requestsOf(back.items).filter((r) => r.req.tags.includes("t21") && r.req.t >= mark.at);
				const target = await until(
					() => (poll(), mine().find((r) => (escOnFirstByte ? r.first : r.content) && !r.end)),
					cfg.turn,
					escOnFirstByte ? "the upstream to start streaming the answer to t21" : "visible answer content from the upstream for t21"
				);
				await sleep(cfg.escAfter);
				poll();
				const stillOn = requestsOf(back.items).find((r) => r.id === target.id);
				const escAt = Date.now();
				tmux.key("Escape");
				facts.esc = {
					escAt,
					upstreamId: target.id,
					upstreamStarted: (escOnFirstByte ? target.first : target.content).t,
					endedBeforeEsc: Boolean(stillOn.end),
					contentSeen: Boolean(stillOn.content),
					outcome: null
				};
				await until(
					() => (
						poll(),
						Boolean(requestsOf(back.items).find((r) => r.id === target.id)?.end) || Date.now() - escAt > cfg.escWithin + 20_000
					),
					cfg.turn,
					"the upstream request of t21 to end"
				);
				// Either Claude Code wrote the interruption, or (reasoning only so far) it put the prompt back in the input box.
				await until(
					() => {
						poll();
						if (
							rows()
								.slice(mark.rows)
								.some((r) => JSON.stringify(r.message ?? "").includes("Request interrupted by user"))
						) {
							facts.esc.outcome = "interrupted";
							return true;
						}
						if (inputLine().includes("[t21]")) {
							facts.esc.outcome = "prompt restored";
							return true;
						}
						return false;
					},
					60_000,
					"the interruption in the transcript or the restored prompt"
				);
				await until(() => (poll(), Date.now() - activity > 2500), 60_000, "quiet after Esc");
				await clearInput();
			} finally {
				stopWatch();
			}
		});
	}
	if (alive) alive = await prompt("t22"); // a normal turn after Esc
	if (alive) alive = await prompt("t23", () => watchPane("subagent")); // one subagent
	// Exit, then resume the same session.
	if (alive) {
		alive = await turn("exit", async () => {
			await exitClaude();
			await until(() => (poll(), hooks.items.some((e) => e.hook_event_name === "SessionEnd")), 10_000, "the SessionEnd hook");
		});
	}
	if (alive) {
		const resumeNew = env("RESUME_MODE", "") === "new";
		alive = await turn("resume", async () => {
			const event = await startClaude(resumeNew ? [] : ["--resume", facts.sessionId]);
			facts.resumeEvent = event;
		});
		if (alive) alive = await prompt("t30");
		if (alive) alive = await prompt("t31");
		if (alive) {
			await turn("exit-2", exitClaude);
		}
	}
} catch (error) {
	if (!facts.sessionId && !dying) abort(`the run could not start: ${error.message}`);
	turns.push({ name: "harness", ok: false, error: String(error.stack ?? error) });
	console.log(`!! ${error.stack ?? error}`);
}
if (dying) await new Promise(() => {}); // abort() is already tearing down and will exit

// ---- Wind down: let in-flight requests finish, then stop everything we started.
await until(() => (poll(true), !inFlight(front.items).length && !inFlight(back.items).length), 25_000, "requests to finish").catch(
	() => {}
);
// Measured before the session is stopped: stopping it would close its connections and hide a request that was still open.
poll(true);
const endState = { front: inFlight(front.items).length, back: inFlight(back.items).length, sessionLeftRunning: tmux.alive() };
const relayAtEnd = facts.relayed
	? await fetch(`${upstreamUrl.origin}/__relay/status`, { signal: AbortSignal.timeout(5000) }).then(
			(r) => r.json().catch(() => ({ up: false })),
			() => ({ up: false })
		)
	: null;
// What the host half said about the aborts it was sent (read before the session is stopped).
const relayAborts = facts.relayed
	? await fetch(`${upstreamUrl.origin}/__relay/aborts`, { signal: AbortSignal.timeout(5000) }).then(
			(r) =>
				r.json().then(
					(one) => (Array.isArray(one?.reports) ? one.reports : null),
					() => null
				),
			() => null
		)
	: null;
tmux.kill();
await sleep(500);
poll(true);
clearInterval(watchdog);

// Fault injection (E2E_FAULT_DELETE=translator,debug,client): remove a log, to show the checks that read it do not pass on a missing file.
for (const name of String(env("E2E_FAULT_DELETE", "")).split(",").filter(Boolean)) {
	const victims = { translator: [path.join(logs, "translator.jsonl")], client: [path.join(logs, "client.jsonl")], debug: debugFiles };
	for (const file of victims[name] ?? []) fs.rmSync(file, { force: true });
}

// ---- Checks.
class NotExercised extends Error {}
const results = [];
/**
 * Run one check: it passes unless it throws. A `NotExercised` error is a third outcome: the session did not do what the check needs
 * (for example the model never started two subagents), which says nothing about the translator.
 * @param {string} name - Check name.
 * @param {() => any} run - The check.
 * @returns {void}
 */
function check(name, run) {
	try {
		const evidence = run();
		results.push("pass");
		console.log(`PASS ${name} ${JSON.stringify(evidence ?? "")}`);
	} catch (error) {
		if (error instanceof NotExercised) {
			results.push("skip");
			console.log(`NOT EXERCISED ${name} ${error.message}`);
		} else {
			results.push("fail");
			console.log(`FAIL ${name} ${error.message ?? error}`);
		}
	}
}
const need = (condition, message) => {
	if (!condition) throw new Error(message);
};
/**
 * A condition only the model can bring about (an edit made, a tool used). With the fake upstream that is a failure; with a real model it is
 * reported as NOT EXERCISED ("the model did not do it"), separately from a translator failure, which the request and log checks catch.
 * @param {boolean} condition - What must hold.
 * @param {string} message - What did not happen.
 * @returns {void}
 */
const modelNeed = (condition, message) => {
	if (condition) return;
	if (isFake) throw new Error(message);
	// Before the model is blamed: did every tool call the upstream answered with reach Claude Code?
	const compared = toolComparison();
	if (!compared.clean)
		throw new Error(`${message}; the translator also changed the tool calls (${compared.summary}), so the model is not the only suspect`);
	throw new NotExercised(`the model did not do it: ${message}`);
};

/**
 * Compare, over the whole session, the tool calls in the upstream's answers (chat completions `tool_calls`) with the `tool_use` blocks in the
 * answers the translator gave Claude Code: how many, which tools, which arguments. Requests that were cut (Esc) or failed have no complete
 * answer on one side and are left out.
 * @returns {{clean: boolean, summary: string, upstream: number, client: number}} Result.
 */
function toolComparison() {
	if (facts.toolComparison) return facts.toolComparison;
	const complete = (list, endpoint) =>
		list.filter(
			(r) => endpoint.test(path0(r.req.url)) && r.end?.dir === "res" && r.end.status === 200 && !r.end.closedAfterEnd && r.end.calls
		);
	const tally = (requests) => {
		const counts = new Map();
		for (const request of requests)
			for (const call of request.end.calls) counts.set(`${call.name} ${call.args}`, (counts.get(`${call.name} ${call.args}`) ?? 0) + 1);
		return counts;
	};
	const up = tally(complete(upstreamRequests, /\/chat\/completions$|\/v1\/messages$/));
	const down = tally(complete(clientRequests, /\/v1\/messages$/));
	const missing = [];
	const extra = [];
	for (const key of new Set([...up.keys(), ...down.keys()])) {
		const delta = (up.get(key) ?? 0) - (down.get(key) ?? 0);
		const label = `${key.split(" ")[0]} x${Math.abs(delta)}`;
		if (delta > 0) missing.push(label);
		if (delta < 0) extra.push(label);
	}
	const sum = (counts) => [...counts.values()].reduce((a, b) => a + b, 0);
	const clean = !missing.length && !extra.length;
	facts.toolComparison = {
		clean,
		upstream: sum(up),
		client: sum(down),
		summary: clean
			? "same calls"
			: `${missing.length ? `answered by the upstream but not delivered: ${missing.slice(0, 5).join(", ")}` : ""}${missing.length && extra.length ? "; " : ""}${extra.length ? `delivered but not in the upstream's answers (or with other arguments): ${extra.slice(0, 5).join(", ")}` : ""}`
	};
	return facts.toolComparison;
}

const allRows = () => rows();
const events = (type, filter = () => true) => hooks.items.filter((e) => e.hook_event_name === type && filter(e));
const upstreamRequests = requestsOf(back.items);
const clientRequests = requestsOf(front.items);
const failedTurns = turns.filter((t) => !t.ok);
const typedTurns = turns.filter((t) => !["exit", "exit-2", "resume", "harness"].includes(t.name));
const turnNamed = (name) => turns.find((t) => t.name === name);
const nonEmpty = (file) => fs.existsSync(file) && fs.statSync(file).size > 0;
const path0 = (url) => String(url).split("?")[0];

check("the box is closed", () => {
	if (!sandboxOn) throw new NotExercised("the sandbox is off (E2E_NO_SANDBOX=1)");
	const seen = facts.sandbox?.seen;
	need(seen, "the box was never probed");
	return {
		realHomeVisible: seen.homeVisible,
		checkoutVisible: seen.checkoutVisible,
		interfacesOutsideLoopback: seen.nonLoopbackInterfaces,
		nonLoopbackListenerReachable: facts.sandbox.canary === "tried" ? seen.canaryReachable : "no such interface here",
		outsideAddressReachable: seen.documentationAddressReachable,
		publicAddressReachable: facts.sandbox.public === "tried" ? seen.publicAddressReachable : facts.sandbox.public,
		harnessPortsReachable: seen.closedPortsReachable,
		harnessLogVisible: seen.harnessLogVisible,
		tmuxSocketVisible: seen.tmuxSocketVisible,
		nestedUnmountRevealsHost: seen.unmountRevealsHost,
		translatorThroughRelay: seen.translatorStatusThroughRelay,
		box: boxMode,
		note: "the box can still write the hook and debug-log folder, so those files are forgeable; the other checks rest on the proxy logs outside the box"
	};
});

check("turns", () => {
	need(!failedTurns.length, `${failedTurns.length} turn(s) failed: ${failedTurns.map((t) => `${t.name}: ${t.error}`).join(" | ")}`);
	need(typedTurns.length >= cfg.minTurns, `only ${typedTurns.length} turns ran, ${cfg.minTurns} are required`);
	return { turns: typedTurns.length, minimum: cfg.minTurns, seconds: Math.round((turns.at(-1).endedAt - turns[0].startedAt) / 1000) };
});

check("the run stayed within its caps", () => {
	need(!facts.capped, facts.capped);
	return {
		chatRequests: chatRequests().length,
		maxRequests: cfg.maxRequests,
		seconds: Math.round((Date.now() - started) / 1000),
		maxSeconds: cfg.maxMs / 1000
	};
});

check("files", () => {
	const read = (name) => (fs.existsSync(path.join(work, name)) ? fs.readFileSync(path.join(work, name), "utf8") : "");
	modelNeed(
		/hello/i.test(read("greeting.txt")) && /second line/i.test(read("greeting.txt")),
		"greeting.txt lacks the created word or the added line"
	);
	modelNeed(/start\s*=\s*10\b/.test(read("src/counter.mjs")), "src/counter.mjs was not edited to 10");
	const missing = facts.fillers.filter((tag) => !fs.existsSync(path.join(work, `scratch-${tag.slice(1)}.txt`)));
	modelNeed(!missing.length, `files not created: ${missing.join(" ")}`);
	return {
		greeting: read("greeting.txt").trim().split("\n"),
		counter: read("src/counter.mjs").split("\n")[0],
		created: facts.fillers.length
	};
});

check("tool calls reached Claude Code as the model made them (count, name, arguments)", () => {
	const compared = toolComparison();
	need(compared.clean, compared.summary);
	if (!compared.upstream) throw new NotExercised("the upstream's answers contained no tool call to compare");
	return { upstreamCalls: compared.upstream, deliveredCalls: compared.client };
});

check("tool calls", () => {
	const uses = new Map();
	const answers = new Map();
	for (const row of allRows()) {
		for (const block of blocks(row)) {
			if (block.type === "tool_use") uses.set(block.id, block.name);
			if (block.type === "tool_result") answers.set(block.tool_use_id, Boolean(block.is_error));
		}
	}
	const names = {};
	for (const name of uses.values()) names[name] = (names[name] ?? 0) + 1;
	modelNeed(uses.size > 0, "no tool call at all");
	const open = [...uses.keys()].filter((id) => !answers.has(id));
	need(!open.length, `${open.length} tool call(s) without a result`);
	const t05 = turnNamed("t05");
	const inT05 = allRows()
		.slice(t05?.rowsFrom ?? 0, t05?.rowsTo ?? 0)
		.flatMap(blocks)
		.filter((block) => block.type === "tool_use");
	modelNeed(inT05.length > 0, "the search turn (t05) made no tool call");
	return {
		calls: uses.size,
		errors: [...answers.values()].filter(Boolean).length,
		byTool: names,
		searchTurnCalls: inT05.map((block) => block.name)
	};
});

check("slash commands", () => {
	const summarize = turnNamed("t09");
	need(summarize?.ok, "/summarize did not complete");
	need(
		upstreamRequests.filter((r) => r.req.tags.includes("t09")).some((r) => r.req.bytes > 0),
		"the expanded /summarize prompt never reached the upstream"
	);
	const context = allRows().find(
		(r) => r.subtype === "local_command" && String(r.content).includes("<local-command-stdout>") && /Context usage/.test(String(r.content))
	);
	need(context, "/context printed no usage report");
	return { summarize: "completed, expanded prompt reached the upstream", context: "usage report printed (local command, no model call)" };
});

check("no retries, stream idle warnings or API errors in the debug log", () => {
	need(debugFiles.length, "no debug log was written");
	const hits = {};
	let scanned = 0;
	let first = null;
	for (const file of debugFiles) {
		need(nonEmpty(file), `the debug log ${file} is missing or empty, so it proves nothing`);
		for (const line of fs.readFileSync(file, "utf8").split("\n")) {
			scanned += 1;
			for (const pattern of trouble) {
				if (!pattern.re.test(line)) continue;
				hits[pattern.name] = (hits[pattern.name] ?? 0) + 1;
				first ??= line.slice(0, 200);
			}
		}
	}
	const failures = events("StopFailure").length;
	need(!Object.keys(hits).length && !failures, `${JSON.stringify(hits)}${failures ? ` StopFailure x${failures}` : ""}; first: ${first}`);
	return { debugLines: scanned, patterns: trouble.length, matches: 0 };
});

check("no failed or repeated /v1/messages requests (from the proxy log, wording-independent)", () => {
	need(nonEmpty(path.join(logs, "client.jsonl")), "the client-side proxy log is missing or empty");
	const calls = clientRequests.filter((r) => path0(r.req.url).endsWith("/v1/messages") && r.req.method === "POST");
	need(calls.length > 0, "no /v1/messages request was recorded");
	const bad = calls.filter((r) => r.end && ((r.end.dir === "res" && r.end.status >= 300) || r.end.dir === "error"));
	need(
		!bad.length,
		`${bad.length} of ${calls.length} /v1/messages request(s) failed: statuses ${bad.map((r) => r.end.status ?? r.end.dir).join(" ")}`
	);
	const repeated = [];
	const seen = new Map();
	for (const call of calls) {
		const earlier = seen.get(call.req.hash);
		if (earlier && earlier.end?.dir !== "res") repeated.push(call.id);
		seen.set(call.req.hash, call);
	}
	need(!repeated.length, `${repeated.length} request(s) were sent again after the first one failed or was cut off`);
	const aborted = calls.filter((r) => r.end?.dir === "abort" && !r.req.tags.includes("t21"));
	need(!aborted.length, `${aborted.length} request(s) other than the Esc turn's were closed by Claude Code before they ended`);
	// A 200 whose stream carries an error event, or never reaches message_stop, is a failure the status code hides (the Esc turn is an abort, so it has no answer here).
	const broken = calls.filter(
		(r) => r.end?.dir === "res" && r.end.status < 300 && r.end.stream && (r.end.stream.error || !r.end.stream.stopped)
	);
	need(
		!broken.length,
		`${broken.length} answer(s) were cut short or carried an error event after a 200 (${broken
			.slice(0, 3)
			.map((r) => `#${r.id} ${r.end.stream.error ? "event: error" : "no message_stop"}`)
			.join(", ")})`
	);
	return { requests: calls.length, failed: 0, repeated: 0, streamsEndedProperly: calls.filter((r) => r.end?.stream).length };
});

check("/compact succeeded", () => {
	const pre = events("PreCompact", (e) => e.trigger === "manual");
	const post = events("PostCompact", (e) => e.trigger === "manual");
	need(pre.length === 1 && post.length === 1, `PreCompact x${pre.length}, PostCompact x${post.length} (manual)`);
	need(String(post[0].compact_summary ?? "").length > 20, "PostCompact carried no summary");
	const boundary = allRows().filter((r) => r.subtype === "compact_boundary" && r.compactMetadata?.trigger === "manual");
	need(boundary.length === 1, `compact_boundary rows (manual): ${boundary.length}`);
	const asked = upstreamRequests.filter((r) => r.req.summary && r.end?.dir === "res" && r.end.status === 200);
	need(asked.length >= 1, "no summary request was answered by the upstream");
	return {
		summaryChars: post[0].compact_summary.length,
		tokens: `${boundary[0].compactMetadata.preTokens} -> ${boundary[0].compactMetadata.postTokens}`
	};
});

check("auto-compaction succeeded", () => {
	const pre = events("PreCompact", (e) => e.trigger === "auto");
	const post = events("PostCompact", (e) => e.trigger === "auto");
	if (pre.length < 1) {
		const largest = Math.max(0, ...upstreamRequests.map((r) => r.end?.tokens ?? 0));
		if (!isFake) {
			// With a real model the big files may simply not have been read: say so only when the tool calls are clean and the logged context stayed well under the window.
			const compared = toolComparison();
			need(compared.clean, `Claude Code never compacted by itself, and the tool calls differ (${compared.summary})`);
			if (largest < Number(cfg.window) * 0.85)
				throw new NotExercised(
					`the conversation only reached ${largest} tokens (window ${cfg.window}); the model did not read the big files`
				);
		}
		need(
			false,
			`Claude Code never compacted by itself in ${facts.grown} large-file turns (window ${cfg.window}; largest prompt ${largest} tokens)`
		);
	}
	need(post.length >= 1 && String(post[0].compact_summary ?? "").length > 20, "auto-compaction started but PostCompact has no summary");
	const boundary = allRows().filter((r) => r.subtype === "compact_boundary" && r.compactMetadata?.trigger === "auto");
	need(boundary.length >= 1, "no compact_boundary row with trigger auto");
	need(turnNamed("t20")?.ok, "the turn after auto-compaction did not complete");
	return {
		autoCompactions: post.length,
		afterLargeFileTurns: facts.grown,
		tokens: `${boundary[0].compactMetadata.preTokens} -> ${boundary[0].compactMetadata.postTokens}`,
		distinctFromManual: true
	};
});

check("subagent turn completed and the two subagents' upstream streams overlapped", () => {
	const t11 = turnNamed("t11");
	need(t11?.ok, "turn t11 did not complete");
	// The events between this turn's prompt and the next real prompt (a background agent's completion notice is not one).
	const all = hooks.items;
	const from = all.findIndex((e) => e.hook_event_name === "UserPromptSubmit" && String(e.prompt).includes("[t11]"));
	const to = all.findIndex(
		(e, at) => at > from && e.hook_event_name === "UserPromptSubmit" && !String(e.prompt).startsWith("<task-notification")
	);
	const window = all.slice(from, to < 0 ? undefined : to);
	const ids = [...new Set(window.filter((e) => e.hook_event_name === "SubagentStart").map((e) => e.agent_id))];
	modelNeed(ids.length >= 2, `${ids.length} subagent(s) started in the turn, 2 are expected`);
	const done = ids.filter((id) => events("SubagentStop", (e) => e.agent_id === id).length);
	need(done.length === ids.length, `${ids.length - done.length} subagent(s) never stopped`);
	const sidechains = ids.map((id) =>
		readRows(path.join(path.dirname(transcriptPath()), facts.sessionId, "subagents", `agent-${id}.jsonl`))
	);
	const answered = sidechains.filter((rowsOf) =>
		rowsOf.some((r) => r.type === "assistant" && blocks(r).some((b) => b.type === "text" && b.text.trim()))
	);
	need(answered.length === ids.length, `${ids.length - answered.length} subagent transcript(s) have no final answer`);
	const worked = sidechains.filter((rowsOf) => rowsOf.some((r) => blocks(r).some((b) => b.type === "tool_use")));
	modelNeed(worked.length === ids.length, `${ids.length - worked.length} subagent(s) made no tool call`);
	// The subagents' own upstream requests: the ones that open with the subagent's whole prompt, never with a prefix of it.
	const openings = sidechains.map((rowsOf) =>
		blocks(rowsOf.find((r) => r.message?.role === "user"))
			.map((b) => b.text ?? "")
			.join("")
	);
	const { own, shared } = matchOwn(openings, upstreamRequests);
	if (own.some((list) => !list.length)) throw new NotExercised("could not tell which upstream requests belong to the subagents");
	if (shared.length)
		throw new NotExercised("the two subagents' opening texts match the same upstream requests, so they cannot be told apart");
	const at = (id, type) => events(type, (e) => e.agent_id === id).map((e) => e.ms);
	const [a, b] = ids;
	const lifetimesOverlap =
		Math.min(at(a, "SubagentStop")[0], at(b, "SubagentStop")[0]) > Math.max(at(a, "SubagentStart")[0], at(b, "SubagentStart")[0]);
	const overlapped = overlapBetween(own[0], own[1]);
	if (!overlapped && !lifetimesOverlap)
		throw new NotExercised("the model ran the subagents one after another, so there was nothing to overlap");
	const longest = Math.max(...own.flat().map((r) => r.end?.ms ?? 0));
	if (!overlapped && !isFake && longest < 5000 && toolComparison().clean)
		throw new NotExercised(`the subagents ran together but their streams were short (longest ${longest} ms) and did not coincide`);
	need(overlapped, "the subagents were running at the same time but their upstream requests never streamed at the same time");
	const peak = overlap(
		[...own[0], ...own[1]],
		Math.min(...own.flat().map((r) => r.first?.t ?? Infinity)),
		Math.max(...own.flat().map((r) => r.end?.t ?? 0))
	);
	need(peak >= 2, `the two subagents' own streams peaked at ${peak} at a time`);
	return {
		subagents: ids.length,
		answered: answered.length,
		subagentRequests: own.map((list) => list.length),
		peakConcurrentSubagentStreams: peak,
		peakConcurrentUpstreamStreams: overlap(upstreamRequests, t11.startedAt, t11.endedAt)
	};
});

check("Esc released the upstream request", () => {
	const esc = facts.esc;
	need(esc, "the Esc turn did not get as far as pressing Esc");
	need(!esc.endedBeforeEsc, "the upstream answer had already finished when Esc was pressed (use a longer answer); nothing was tested");
	const upstream = requestsOf(back.items).find((r) => r.id === esc.upstreamId);
	need(upstream.end, "the upstream request was still open at the end of the run");
	need(
		upstream.end.dir === "abort" && upstream.end.sawEnd === false,
		`the upstream request ended as "${upstream.end.dir}" (${JSON.stringify(upstream.end)}), not as a client abort before the stream's end marker`
	);
	const lag = upstream.end.t - esc.escAt;
	need(
		lag <= cfg.escWithin,
		`the upstream connection closed ${(lag / 1000).toFixed(1)} s after Esc; the limit is ${cfg.escWithin / 1000} s`
	);
	const client = clientRequests.filter((r) => r.req.tags.includes("t21") && r.end?.dir === "abort").at(-1);
	need(client, "Claude Code's request to the translator was not recorded as closed by the client");
	let closed = null;
	if (upstreamOwnLog) {
		// The fake's own records, tied to this turn's request: the connection of a t21 request closed before its answer was finished.
		const fakeRows = readRows(upstreamOwnLog);
		const mine = new Set(fakeRows.filter((r) => r.event === "request" && r.tag === "t21" && !r.summary).map((r) => r.id));
		closed = fakeRows.filter((r) => r.event === "close" && mine.has(r.id) && r.finished === false).length;
		need(closed >= 1, "the fake upstream never saw the t21 request's connection close before it finished its answer");
	}
	need(esc.outcome, "neither an interruption in the transcript nor a restored prompt followed Esc");
	need(turnNamed("t22")?.ok, "the normal turn after Esc did not complete");
	let hostReport = null;
	if (facts.relayed) {
		// Behind a relay the pod side cannot tell whether the model server's request was cancelled: the host half says so in a report.
		const mine = (relayAborts ?? []).filter((r) => r.at >= esc.escAt - 1000 && r.at <= esc.escAt + cfg.escWithin + 10_000);
		if (mine.length) {
			need(
				mine.some((r) => r.upstream),
				`the host half received the abort but cancelled no upstream request (${JSON.stringify(mine)})`
			);
			hostReport = mine.length;
		} else if (!closed) {
			throw new NotExercised(
				"pod side only: the abort left the translator and reached the relay's pod half, but the host half sent no report that it cancelled the model server's request"
			);
		}
	}
	return {
		outcome: esc.outcome,
		visibleContentBeforeEsc: esc.contentSeen,
		upstreamStreamedMs: esc.escAt - esc.upstreamStarted,
		escToClientCloseMs: client.end.t - esc.escAt,
		escToUpstreamCloseMs: lag,
		limitMs: cfg.escWithin,
		upstreamBytesBeforeAbort: upstream.end.bytes,
		fakeT21ConnectionsClosedMidAnswer: closed,
		relayHostReports: hostReport,
		nextTurn: "completed"
	};
});

check("nothing left in flight at the end", () => {
	need(!endState.front && !endState.back, `${endState.front} client-side and ${endState.back} upstream request(s) never finished`);
	need(!endState.sessionLeftRunning, "Claude Code was still running at the end");
	return { clientRequests: clientRequests.length, upstreamRequests: upstreamRequests.length, inFlight: 0 };
});

check("count_tokens", () => {
	const calls = clientRequests.filter((r) => path0(r.req.url).endsWith("/count_tokens"));
	if (!calls.length) throw new NotExercised("Claude Code never called count_tokens in this session (a finding, not a failure)");
	const bad = calls.filter((r) => r.end?.dir !== "res" || r.end.status >= 300);
	need(!bad.length, `${bad.length} of ${calls.length} count_tokens call(s) were not answered successfully`);
	return { calls: calls.length };
});

check("resumed session has its earlier context", () => {
	const start = facts.resumeEvent;
	need(start, "the session was not restarted");
	need(start.source === "resume", `the restarted session reports SessionStart source "${start.source}", not "resume"`);
	need(start.session_id === facts.sessionId, "the resumed session has another session id");
	const exitedAt = turnNamed("exit").startedAt;
	const resumedAt = turnNamed("resume").startedAt;
	const chat = upstreamRequests.filter((r) => r.req.messages > 0 && /\/chat\/completions$|\/v1\/messages$/.test(path0(r.req.url)));
	// Before: the fullest request of the last turn before the exit. After: the FIRST request of the same conversation (same opening
	// message) that carries the first prompt typed after the resume.
	const before = chat.filter((r) => r.req.t < exitedAt && r.req.tags.includes("t23")).sort((x, y) => y.req.messages - x.req.messages)[0];
	need(before, "no t23 request was found before the exit");
	const after = chat
		.filter((r) => r.req.t >= resumedAt && r.req.tags.includes("t30") && r.req.opener === before.req.opener)
		.sort((x, y) => x.req.t - y.req.t)[0];
	need(after, "no request after the resume belongs to the same conversation and carries the first prompt");
	const lost = before.req.tags.filter((tag) => !after.req.tags.includes(tag));
	need(!lost.length, `the first request after the resume lacks earlier turns: ${lost.join(" ")}`);
	need(
		after.req.messages > before.req.messages,
		`${after.req.messages} messages in the first request after the resume, ${before.req.messages} before the exit`
	);
	return {
		turnsBefore: before.req.tags.join(" "),
		turnsAfter: after.req.tags.join(" "),
		messagesBefore: before.req.messages,
		messagesAfter: after.req.messages,
		earlierTurnsPresent: before.req.tags.length,
		turnsAfterResume: ["t30", "t31"].filter((t) => turnNamed(t)?.ok)
	};
});

check("the translator logged no errors", () => {
	const file = path.join(logs, "translator.jsonl");
	need(nonEmpty(file), "the translator log is missing or empty, so it proves nothing");
	const lines = readRows(file);
	const errors = lines.filter((r) => r.level === "error");
	need(
		!errors.length,
		`${errors.length} error event(s): ${errors
			.slice(0, 2)
			.map((r) => r.message)
			.join(" | ")}`
	);
	return { events: lines.length, errors: 0 };
});

check("the upstream relay stayed up", () => {
	if (!facts.relayed) throw new NotExercised("the upstream is not behind a relay");
	need(relayAtEnd?.up, "the relay's stream to the host half dropped during the run");
	return { up: true };
});

// ---- Load figures and where the evidence is.
const chat = upstreamRequests.filter((r) => /\/chat\/completions$/.test(path0(r.req.url)));
const sizes = upstreamRequests.map((r) => r.req.bytes);
const prompted = upstreamRequests.map((r) => r.end?.tokens ?? 0);
console.log(
	`INFO upstream requests: ${upstreamRequests.length} (${chat.length} chat completions), request bodies: ${Math.round(sizes.reduce((a, b) => a + b, 0) / 1024)} KiB in total, largest ${Math.round(Math.max(0, ...sizes) / 1024)} KiB, largest reported prompt ${Math.max(0, ...prompted)} tokens`
);
console.log(`INFO client requests: ${clientRequests.length}, pane captures: ${fs.readdirSync(panes).length} in ${panes}`);
console.log(`INFO logs: ${logs} (box/hooks.jsonl, client.jsonl, upstream.jsonl, translator.jsonl, box/debug-*.log)`);
const counted = {};
for (const event of hooks.items) counted[event.hook_event_name] = (counted[event.hook_event_name] ?? 0) + 1;
console.log(`INFO hook events: ${JSON.stringify(counted)}`);
if (process.env.PRINT_PANES) {
	const files = fs.readdirSync(panes).sort();
	for (const prefix of ["esc-", "subagents-", "FAILED-"]) {
		const picked = files.filter((f) => f.startsWith(prefix) && fs.statSync(path.join(panes, f)).size > 100);
		for (const file of [...new Set([picked[1], picked[Math.floor(picked.length / 2)], picked.at(-1)])].filter(Boolean)) {
			console.log(`---- ${file}\n${fs.readFileSync(path.join(panes, file), "utf8").replace(/\n+$/, "")}`);
		}
	}
}

await teardown();
const count = (state) => results.filter((one) => one === state).length;
console.log(`${count("pass")}/${results.length} checks passed, ${count("skip")} not exercised, ${count("fail")} failed`);
process.exit(count("fail"));
