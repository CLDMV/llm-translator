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
 * session, then checks on what happened, one PASS/FAIL line each (the exit code is the number of failed checks). Issue #63.
 *
 * What it starts (all on 127.0.0.1, nothing else is contacted): the translator, a logging proxy between Claude Code and the translator
 * (`client.jsonl`), a logging proxy between the translator and the upstream (`upstream.jsonl`) and, by default, `fake-vllm.mjs` as the upstream.
 * `UPSTREAM=<url>` uses a real vLLM instead. Claude Code runs with the isolated environment of `claude-env.mjs`, in a scratch home and project
 * under `E2E_DIR/interactive`. Turn completion comes from Claude Code hooks (written to `hooks.jsonl`), the session transcript and the proxy
 * logs, never from fixed sleeps. Pane captures go to `logs/interactive/panes/`.
 *
 * `--dangerously-skip-permissions` is passed here, and only here, because HOME and the project are throwaway folders: an unattended tool call
 * can only touch scratch files. Never point this at a real HOME or project.
 *
 *   node tools/e2e/interactive.mjs                                   # fake upstream
 *   UPSTREAM=http://<vllm-host>:8000 MODEL=<served model> node tools/e2e/interactive.mjs
 *
 * Environment: `UPSTREAM` (`fake` by default, or a vLLM base URL), `MODEL` (served model name, default qwen3-1.7b), `PORT` (translator, 8787),
 * `FRONT_PORT` (proxy in front of the translator, 8788), `BACK_PORT` (proxy behind it, 8101), `FAKE_PORT` (8102), `CLAUDE_BIN` (default `claude`),
 * `AUTO_COMPACT_WINDOW` (tokens, at least 100000, default 100000), `TURN_TIMEOUT` (seconds per turn, default 300), `MIN_TURNS` (default 30),
 * `ESC_AFTER` (seconds of streaming before Esc, default 3), `ESC_WITHIN` (seconds the abort must reach the upstream, default 10), `GROW_MAX`
 * (most large-file turns while waiting for auto-compaction, default 8), `CLAUDE_EXTRA_ENV` (space-separated `NAME=value` for Claude Code),
 * `TRANSLATOR_ARGS` (extra translator arguments), `PRINT_PANES` (set to print key pane captures), `E2E_DIR`. Fault injection, to prove the checks
 * can fail: `FAKE_FAULT` (see fake-vllm.mjs), `PROXY_IGNORE_CLOSE` and `PROXY_FAIL` (see log-proxy.mjs) and `RESUME_MODE=new` (start a fresh session instead of resuming).
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dir } from "./paths.mjs";
import { claudeEnv } from "./claude-env.mjs";
import { seed, prompts } from "./interactive-script.mjs";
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
	readRows,
	blocks,
	trouble,
	selfTest
} from "./interactive-lib.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const root = path.join(dir, "interactive");
const home = path.join(root, "cc-home");
const work = path.join(root, "cc-work");
const logs = path.join(root, "logs");
const panes = path.join(logs, "interactive", "panes");
const env = (name, fallback) => process.env[name] ?? fallback;
const cfg = {
	upstream: env("UPSTREAM", "fake"),
	model: env("MODEL", "qwen3-1.7b"),
	port: Number(env("PORT", 8787)),
	front: Number(env("FRONT_PORT", 8788)),
	back: Number(env("BACK_PORT", 8101)),
	fake: Number(env("FAKE_PORT", 8102)),
	claude: env("CLAUDE_BIN", "claude"),
	window: env("AUTO_COMPACT_WINDOW", "100000"),
	turn: Number(env("TURN_TIMEOUT", 300)) * 1000,
	minTurns: Number(env("MIN_TURNS", 30)),
	escAfter: Number(env("ESC_AFTER", 3)) * 1000,
	escWithin: Number(env("ESC_WITHIN", 10)) * 1000,
	growMax: Number(env("GROW_MAX", 8))
};
const isFake = cfg.upstream === "fake";

selfTest();
fs.rmSync(root, { recursive: true, force: true });
for (const folder of [home, work, panes]) fs.mkdirSync(folder, { recursive: true });
seed(work);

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
const hookFile = path.join(logs, "hooks.jsonl");
// One locked write per event: hooks of two subagents start at the same moment, and unlocked writes in pieces interleave and lose events.
const hook = {
	type: "command",
	command: `ms=$(date +%s%3N); data=$(cat); { flock 9; printf '%s %s\\n' "$ms" "$data" >&9; } 9>>${hookFile}`
};
fs.writeFileSync(
	path.join(home, ".claude", "settings.json"),
	JSON.stringify({
		skipDangerousModePermissionPrompt: true,
		hooks: Object.fromEntries(hookEvents.map((name) => [name, [{ hooks: [hook] }]]))
	})
);

// ---- Processes.
const children = [];
/**
 * Start a helper process whose output goes to `logs/<name>.out`.
 * @param {string} name - Name.
 * @param {string[]} args - `node` arguments.
 * @param {Record<string, string>} extra - Extra environment.
 * @returns {void}
 */
function start(name, args, extra = {}) {
	const out = fs.openSync(path.join(logs, `${name}.out`), "a");
	const child = spawn("node", args, { cwd: repo, env: { ...process.env, E2E_DIR: root, ...extra }, stdio: ["ignore", out, out] });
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

const tmux = new Tmux(`llmt-e2e-${process.pid}`);
const hooks = new Feed(hookFile, parseHook);
const front = new Feed(path.join(logs, "client.jsonl"), parseProxy);
const back = new Feed(path.join(logs, "upstream.jsonl"), parseProxy);
let activity = Date.now();
/**
 * Read every log; remembers when anything last happened.
 * @returns {void}
 */
function poll() {
	if (hooks.poll() + front.poll() + back.poll() > 0) activity = Date.now();
}

// ---- Session helpers.
const turns = [];
const note = (text) => console.log(`.. ${text}`);
const claudeArgs = (extra) => [
	"--dangerously-skip-permissions",
	"--debug-file",
	path.join(logs, `debug-${debugFiles.length + 1}.log`),
	...extra
];
const debugFiles = [];
const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const extraEnv = Object.fromEntries(
	String(env("CLAUDE_EXTRA_ENV", ""))
		.split(/\s+/)
		.filter(Boolean)
		.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])
);

/**
 * Start Claude Code in tmux and wait until its first `SessionStart` hook.
 * @param {string[]} extra - Extra arguments (`--resume <id>`).
 * @returns {Promise<any>} The `SessionStart` event.
 */
async function startClaude(extra = []) {
	const mark = hooks.items.length;
	const args = claudeArgs(extra);
	debugFiles.push(args[2]);
	const variables = claudeEnv({
		home,
		port: cfg.front,
		model: cfg.model,
		extra: { TERM: "xterm-256color", CLAUDE_CODE_AUTO_COMPACT_WINDOW: cfg.window, ...extraEnv }
	});
	const assignments = Object.entries(variables).map(([name, value]) => `${name}=${quote(value)}`);
	tmux.start(`exec env -i ${assignments.join(" ")} ${quote(cfg.claude)} ${args.map(quote).join(" ")}`, work);
	const event = await until(
		() => (poll(), hooks.items.slice(mark).find((e) => e.hook_event_name === "SessionStart")),
		60_000,
		"Claude Code's SessionStart hook"
	);
	await screenStable();
	return event;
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
const stackDown = async () => {
	tmux.kill();
	await stopAll();
};
process.on("SIGINT", () => stackDown().finally(() => process.exit(130)));

if (isFake) start("fake", ["tools/e2e/fake-vllm.mjs"], { FAKE_PORT: String(cfg.fake), FAKE_VERSION: "0.1.dev21830" });
start("back-proxy", ["tools/e2e/log-proxy.mjs"], {
	LISTEN: String(cfg.back),
	TARGET: isFake ? String(cfg.fake) : cfg.upstream,
	LOG: "upstream"
});
if (isFake)
	await until(
		() =>
			fetch(`http://127.0.0.1:${cfg.fake}/v1/models`).then(
				(r) => r.ok,
				() => false
			),
		30_000,
		"the fake upstream",
		300
	);
start("translator", [
	"--conditions=llm-translator-dev",
	"src/bin/llm-translator.mjs",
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
	TARGET: String(cfg.port),
	LOG: "client",
	PROXY_IGNORE_CLOSE: ""
});
await ready(cfg.port, "the translator");
await ready(cfg.front, "the client-side proxy");
note(
	`stack up: ${isFake ? "fake upstream" : cfg.upstream}, translator :${cfg.port}, proxies :${cfg.front} (client) and :${cfg.back} (upstream)`
);

const facts = { fillers: [], grown: 0, esc: null, sessionId: null, resumeEvent: null };
let firstEvent;
try {
	firstEvent = await startClaude();
	facts.sessionId = firstEvent.session_id;
	note(`Claude Code is up, session ${facts.sessionId}`);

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
	// Esc in the middle of a stream.
	if (alive) {
		alive = await turn("t21-esc", async (mark) => {
			const stopWatch = watchPane("esc");
			try {
				await submit(prompts.t21, () =>
					sinceMark(mark).some((e) => e.hook_event_name === "UserPromptSubmit" && String(e.prompt).includes("[t21]"))
				);
				const target = await until(
					() => (poll(), requestsOf(back.items).find((r) => r.req.tags.includes("t21") && r.first && !r.end && r.req.t >= mark.at)),
					cfg.turn,
					"the upstream to start streaming the answer to t21"
				);
				await sleep(cfg.escAfter);
				poll();
				const stillOn = requestsOf(back.items).find((r) => r.id === target.id);
				const escAt = Date.now();
				tmux.key("Escape");
				facts.esc = { escAt, upstreamId: target.id, upstreamStarted: target.first.t, endedBeforeEsc: Boolean(stillOn.end) };
				await until(
					() => (
						poll(),
						Boolean(requestsOf(back.items).find((r) => r.id === target.id)?.end) || Date.now() - escAt > cfg.escWithin + 20_000
					),
					cfg.turn,
					"the upstream request of t21 to end"
				);
				await until(
					() => (
						poll(),
						rows()
							.slice(mark.rows)
							.some((r) => JSON.stringify(r.message ?? "").includes("Request interrupted by user"))
					),
					60_000,
					"the interruption in the transcript"
				);
				await until(() => (poll(), Date.now() - activity > 2500), 60_000, "quiet after Esc");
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
	turns.push({ name: "harness", ok: false, error: String(error.stack ?? error) });
	console.log(`!! ${error.stack ?? error}`);
}

// ---- Wind down: let in-flight requests finish, then stop everything we started.
await until(() => (poll(), !inFlight(front.items).length && !inFlight(back.items).length), 25_000, "requests to finish").catch(() => {});
// Measured before the session is stopped: stopping it would close its connections and hide a request that was still open.
poll();
const endState = { front: inFlight(front.items).length, back: inFlight(back.items).length, sessionLeftRunning: tmux.alive() };
tmux.kill();
await sleep(500);
poll();

// ---- Checks.
const results = [];
/**
 * Run one check: it passes unless it throws; the returned object is printed as evidence.
 * @param {string} name - Check name.
 * @param {() => any} run - The check.
 * @returns {void}
 */
function check(name, run) {
	try {
		const evidence = run();
		results.push(true);
		console.log(`PASS ${name} ${JSON.stringify(evidence ?? "")}`);
	} catch (error) {
		results.push(false);
		console.log(`FAIL ${name} ${error.message ?? error}`);
	}
}
const need = (condition, message) => {
	if (!condition) throw new Error(message);
};

const allRows = () => rows();
const events = (type, filter = () => true) => hooks.items.filter((e) => e.hook_event_name === type && filter(e));
const upstreamRequests = requestsOf(back.items);
const clientRequests = requestsOf(front.items);
const failedTurns = turns.filter((t) => !t.ok);
const typedTurns = turns.filter((t) => !["exit", "exit-2", "resume", "harness"].includes(t.name));
const turnNamed = (name) => turns.find((t) => t.name === name);

check("turns", () => {
	need(!failedTurns.length, `${failedTurns.length} turn(s) failed: ${failedTurns.map((t) => `${t.name}: ${t.error}`).join(" | ")}`);
	need(typedTurns.length >= cfg.minTurns, `only ${typedTurns.length} turns ran, ${cfg.minTurns} are required`);
	return { turns: typedTurns.length, minimum: cfg.minTurns, seconds: Math.round((turns.at(-1).endedAt - turns[0].startedAt) / 1000) };
});

check("files", () => {
	const read = (name) => fs.readFileSync(path.join(work, name), "utf8");
	need(
		/hello/i.test(read("greeting.txt")) && /second line/i.test(read("greeting.txt")),
		"greeting.txt lacks the created word or the added line"
	);
	need(/start\s*=\s*10\b/.test(read("src/counter.mjs")), "src/counter.mjs was not edited to 10");
	const missing = facts.fillers.filter((tag) => !fs.existsSync(path.join(work, `scratch-${tag.slice(1)}.txt`)));
	need(!missing.length, `files not created: ${missing.join(" ")}`);
	return {
		greeting: read("greeting.txt").trim().split("\n"),
		counter: read("src/counter.mjs").split("\n")[0],
		created: facts.fillers.length
	};
});

check("tool calls", () => {
	const uses = new Map();
	const results = new Map();
	for (const row of allRows()) {
		for (const block of blocks(row)) {
			if (block.type === "tool_use") uses.set(block.id, block.name);
			if (block.type === "tool_result") results.set(block.tool_use_id, Boolean(block.is_error));
		}
	}
	const names = {};
	for (const name of uses.values()) names[name] = (names[name] ?? 0) + 1;
	for (const name of ["Read", "Write", "Edit"]) need(names[name], `no ${name} tool call`);
	const open = [...uses.keys()].filter((id) => !results.has(id));
	need(!open.length, `${open.length} tool call(s) without a result`);
	return { calls: uses.size, errors: [...results.values()].filter(Boolean).length, byTool: names };
});

check("slash commands", () => {
	const summarize = turnNamed("t09");
	need(summarize?.ok, "/summarize did not complete");
	const expanded = upstreamRequests.filter((r) => r.req.tags.includes("t09")).some((r) => r.req.bytes > 0);
	need(expanded, "the expanded /summarize prompt never reached the upstream");
	const context = allRows().find(
		(r) => r.subtype === "local_command" && String(r.content).includes("<local-command-stdout>") && /Context usage/.test(String(r.content))
	);
	need(context, "/context printed no usage report");
	return { summarize: "completed, expanded prompt reached the upstream", context: "usage report printed (local command, no model call)" };
});

check("no retries, stream idle warnings or API errors in the debug log", () => {
	need(debugFiles.length, "no debug log");
	const hits = {};
	let scanned = 0;
	let first = null;
	for (const file of debugFiles) {
		for (const line of fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : []) {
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
	need(pre.length >= 1, `Claude Code never compacted by itself in ${facts.grown} large-file turns (window ${cfg.window})`);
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

check("subagent turn completed and upstream streams overlapped", () => {
	const t11 = turnNamed("t11");
	need(t11?.ok, "turn t11 did not complete");
	// The events between this turn's prompt and the next real prompt (a background agent's completion notice is not one).
	const all = hooks.items;
	const from = all.findIndex((e) => e.hook_event_name === "UserPromptSubmit" && String(e.prompt).includes("[t11]"));
	const to = all.findIndex(
		(e, at) => at > from && e.hook_event_name === "UserPromptSubmit" && !String(e.prompt).startsWith("<task-notification")
	);
	const ids = [
		...new Set(
			all
				.slice(from, to < 0 ? undefined : to)
				.filter((e) => e.hook_event_name === "SubagentStart")
				.map((e) => e.agent_id)
		)
	];
	need(ids.length >= 2, `${ids.length} subagent(s) started in the turn, 2 are expected`);
	const done = ids.filter((id) => events("SubagentStop", (e) => e.agent_id === id).length);
	need(done.length === ids.length, `${ids.length - done.length} subagent(s) never stopped`);
	const sidechains = ids.map((id) => path.join(path.dirname(transcriptPath()), facts.sessionId, "subagents", `agent-${id}.jsonl`));
	const answered = sidechains.filter((file) =>
		readRows(file).some((r) => r.type === "assistant" && blocks(r).some((b) => b.type === "text" && b.text.trim()))
	);
	need(answered.length === ids.length, `${ids.length - answered.length} subagent transcript(s) have no final answer`);
	const peak = overlap(upstreamRequests, t11.startedAt, t11.endedAt);
	need(peak >= 2, `at most ${peak} upstream stream(s) were open at once during the subagent turn`);
	return { subagents: ids.length, answered: answered.length, peakConcurrentUpstreamStreams: peak };
});

check("Esc released the upstream request", () => {
	const esc = facts.esc;
	need(esc, "the Esc turn did not get as far as pressing Esc");
	need(!esc.endedBeforeEsc, "the upstream answer had already finished when Esc was pressed (use a longer answer); nothing was tested");
	const upstream = requestsOf(back.items).find((r) => r.id === esc.upstreamId);
	need(upstream.end, "the upstream request was still open at the end of the run");
	need(upstream.end.dir === "abort", `the upstream request ended as "${upstream.end.dir}" (${JSON.stringify(upstream.end)}), not aborted`);
	const lag = upstream.end.t - esc.escAt;
	need(
		lag <= cfg.escWithin,
		`the upstream connection closed ${(lag / 1000).toFixed(1)} s after Esc; the limit is ${cfg.escWithin / 1000} s`
	);
	const client = clientRequests.filter((r) => r.req.tags.includes("t21") && r.end?.dir === "abort").at(-1);
	need(client, "Claude Code's request to the translator was not recorded as closed by the client");
	const closed = isFake ? readRows(path.join(logs, "fake.jsonl")).filter((r) => r.event === "close" && r.finished === false).length : null;
	if (isFake) need(closed >= 1, "the fake upstream never saw a connection close before it finished its answer");
	const interrupted = allRows().some((r) => JSON.stringify(r.message ?? "").includes("Request interrupted by user"));
	need(interrupted, "the transcript has no interruption row");
	return {
		upstreamStreamedMs: esc.escAt - esc.upstreamStarted,
		escToClientCloseMs: client.end.t - esc.escAt,
		escToUpstreamCloseMs: lag,
		limitMs: cfg.escWithin,
		upstreamBytesBeforeAbort: upstream.end.bytes,
		fakeConnectionsClosedMidAnswer: closed,
		nextTurn: turnNamed("t22")?.ok ? "completed" : "FAILED"
	};
});

check("nothing left in flight at the end", () => {
	need(!endState.front && !endState.back, `${endState.front} client-side and ${endState.back} upstream request(s) never finished`);
	need(!endState.sessionLeftRunning, "Claude Code was still running at the end");
	return { clientRequests: clientRequests.length, upstreamRequests: upstreamRequests.length, inFlight: 0 };
});

check("count_tokens", () => {
	const calls = clientRequests.filter((r) => String(r.req.url).includes("count_tokens"));
	const bad = calls.filter((r) => r.end?.dir !== "res" || r.end.status >= 300);
	need(!bad.length, `${bad.length} of ${calls.length} count_tokens call(s) were not answered successfully`);
	return { calls: calls.length, finding: calls.length ? undefined : "Claude Code never called count_tokens in this session" };
});

check("resumed session has its earlier context", () => {
	const start = facts.resumeEvent;
	need(start, "the session was not restarted");
	need(start.source === "resume", `the restarted session reports SessionStart source "${start.source}", not "resume"`);
	need(start.session_id === facts.sessionId, "the resumed session has another session id");
	need(turnNamed("exit") && turnNamed("resume"), "the session was never exited and resumed");
	const exited = turnNamed("exit").startedAt;
	const resumed = turnNamed("resume").startedAt;
	const main = (tag, from, to) =>
		upstreamRequests
			.filter((r) => r.req.tags.includes(tag) && r.req.messages && r.req.t >= from && r.req.t < to)
			.sort((a, b) => b.req.bytes - a.req.bytes)[0];
	const before = main("t23", 0, exited) ?? main("t22", 0, exited);
	const after = main("t30", resumed, Infinity);
	need(before && after, "no upstream request found before the exit or after the resume");
	const lost = before.req.tags.filter((tag) => !after.req.tags.includes(tag));
	need(!lost.length, `the first request after the resume lacks earlier turns: ${lost.join(" ")}`);
	need(after.req.messages >= before.req.messages, `${after.req.messages} messages after the resume, ${before.req.messages} before`);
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
	const lines = readRows(path.join(logs, "translator.jsonl"));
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

// ---- Load figures and where the evidence is.
const chat = upstreamRequests.filter((r) => String(r.req.url).includes("/chat/completions"));
const sizes = upstreamRequests.map((r) => r.req.bytes);
const prompted = upstreamRequests.map((r) => r.end?.tokens ?? 0);
console.log(
	`INFO upstream requests: ${upstreamRequests.length} (${chat.length} chat completions), request bodies: ${Math.round(sizes.reduce((a, b) => a + b, 0) / 1024)} KiB in total, largest ${Math.round(Math.max(0, ...sizes) / 1024)} KiB, largest reported prompt ${Math.max(0, ...prompted)} tokens`
);
console.log(`INFO client requests: ${clientRequests.length}, pane captures: ${fs.readdirSync(panes).length} in ${panes}`);
console.log(`INFO logs: ${logs} (hooks.jsonl, client.jsonl, upstream.jsonl, translator.jsonl, debug-*.log)`);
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

await stopAll();
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed);
