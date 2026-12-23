/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/sandbox.mjs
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
 * @fileoverview The bubblewrap box Claude Code runs in for `interactive.mjs`. A scratch HOME is not a sandbox: the model's shell runs as the
 * Unix user and could read the real home, the checkout and the ssh keys. The box shows it only what it needs:
 *
 * - read-only: `/usr`, `/etc`, the node install, and the Claude Code install (found from `CLAUDE_BIN`);
 * - read-write: the scratch project, the scratch home, and a folder for the hook and debug-log files;
 * - read-only at `/run/box`: a folder with a unix socket of the proxy in front of the translator, plus the small in-box relay that turns
 *   that socket into the loopback port Claude Code is configured with;
 * - its own PID, IPC, UTS and network namespace (`--unshare-net`): the only network is that loopback, which reaches nothing but the translator;
 * - an empty environment (`--clearenv`): no ssh agent, no tokens.
 *
 * `probe` runs a script in the same box before the first turn and reports what is reachable; `SANDBOX_FAULT=home|repo|net` opens one hole on
 * purpose so that probe can be seen to fail.
 */
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { spawnSync } from "node:child_process";

const inside = (file, folder) => file === folder || file.startsWith(`${folder}/`);

/**
 * Find the Claude Code executable and the folder to expose for it.
 * @param {string} bin - `CLAUDE_BIN`: a path (absolute or relative to the current folder) or a name found on `PATH`.
 * @returns {{exe: string, bind: string|null}} Absolute real path to run, and the folder to bind read-only (null under `/usr`).
 */
export function resolveClaude(bin) {
	let found = bin;
	if (!bin.includes("/")) {
		const hit = (process.env.PATH ?? "")
			.split(":")
			.map((folder) => path.join(folder, bin))
			.find((file) => isExecutable(file));
		if (!hit) throw new Error(`CLAUDE_BIN "${bin}" is not on PATH`);
		found = hit;
	}
	found = path.resolve(found);
	if (!isExecutable(found)) throw new Error(`CLAUDE_BIN "${found}" does not exist or is not executable`);
	const exe = fs.realpathSync(found);
	if (inside(exe, "/usr")) return { exe, bind: null };
	const parts = exe.split("/");
	const at = parts.indexOf("node_modules");
	return { exe, bind: at > 0 ? parts.slice(0, at + 1).join("/") : path.dirname(exe) };
}

/**
 * @param {string} file - Path.
 * @returns {boolean} Whether it is an executable file.
 */
function isExecutable(file) {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/**
 * Check that bubblewrap is installed and can create the namespaces here.
 * @returns {{ok: boolean, message?: string}} Result.
 */
export function bwrapWorks() {
	const result = spawnSync("bwrap", ["--unshare-pid", "--unshare-net", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "true"], {
		encoding: "utf8"
	});
	if (result.error) return { ok: false, message: `bwrap could not be started: ${result.error.message}` };
	if (result.status !== 0) return { ok: false, message: `bwrap cannot create its namespaces here: ${String(result.stderr).trim()}` };
	return { ok: true };
}

/**
 * Build the bubblewrap arguments up to (not including) the command.
 * @param {{home: string, work: string, shared: string, socketDir: string, claude: {bind: string|null}, repo: string, env: Record<string, string>, fault?: string}} options - What to expose.
 * @returns {string[]} Arguments.
 */
export function boxArgs({ home, work, shared, socketDir, claude, repo, env, fault = "" }) {
	const args = [
		"--unshare-pid",
		"--unshare-ipc",
		"--unshare-uts",
		"--die-with-parent",
		"--clearenv",
		"--ro-bind",
		"/usr",
		"/usr",
		"--ro-bind",
		"/etc",
		"/etc"
	];
	if (fault !== "net") args.push("--unshare-net");
	for (const link of ["/bin", "/sbin", "/lib", "/lib64", "/lib32"]) {
		try {
			if (fs.lstatSync(link).isSymbolicLink()) args.push("--symlink", fs.readlinkSync(link), link);
			else args.push("--ro-bind", link, link);
		} catch {
			// not present on this system
		}
	}
	args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
	const node = fs.realpathSync(process.execPath);
	if (!inside(node, "/usr")) args.push("--ro-bind", path.dirname(path.dirname(node)), path.dirname(path.dirname(node)));
	if (claude.bind) args.push("--ro-bind", claude.bind, claude.bind);
	args.push("--bind", home, home, "--bind", work, work, "--bind", shared, shared, "--ro-bind", socketDir, "/run/box");
	const real = os.homedir();
	if (fault === "home" && fs.existsSync(real)) args.push("--ro-bind", real, real);
	if (fault === "repo") args.push("--ro-bind", repo, repo);
	args.push("--chdir", work);
	for (const [name, value] of Object.entries(env)) args.push("--setenv", name, value);
	return args;
}

/** The directories on PATH inside the box (the node install is added when it is not under /usr). */
export function boxPath() {
	const node = path.dirname(fs.realpathSync(process.execPath));
	return ["/usr/local/bin", "/usr/bin", "/bin", ...(inside(node, "/usr") ? [] : [node])].join(":");
}

/** Source of the relay that runs inside the box: loopback port to the unix socket of the proxy in front of the translator. */
export const relaySource = `import net from "node:net";
net
	.createServer((client) => {
		const upstream = net.connect(process.env.BOX_SOCKET);
		client.pipe(upstream).pipe(client);
		const stop = () => {
			client.destroy();
			upstream.destroy();
		};
		client.on("error", stop);
		upstream.on("error", stop);
	})
	.listen(Number(process.env.BOX_PORT), "127.0.0.1");
`;

/** Source of the probe: what can this box reach? Prints one JSON line. */
export const probeSource = `import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import http from "node:http";
const env = process.env;
const writes = (file) => {
	try {
		fs.writeFileSync(file, "x");
		fs.rmSync(file);
		return true;
	} catch {
		return false;
	}
};
const connects = (host, port) =>
	new Promise((resolve) => {
		const socket = net.connect({ host, port, timeout: 2000 });
		socket.on("connect", () => (socket.destroy(), resolve(true)));
		socket.on("timeout", () => (socket.destroy(), resolve(false)));
		socket.on("error", () => resolve(false));
	});
const status = () =>
	new Promise((resolve) => {
		const request = http.get({ host: "127.0.0.1", port: Number(env.BOX_PORT), path: "/v1/models", timeout: 20000 }, (res) => {
			res.resume();
			resolve(res.statusCode);
		});
		request.on("error", () => resolve(0));
		request.on("timeout", () => (request.destroy(), resolve(0)));
	});
const out = {
	homeVisible: fs.existsSync(env.PROBE_HOME),
	checkoutVisible: fs.existsSync(env.PROBE_REPO + "/package.json"),
	sshAgentVariable: Boolean(env.SSH_AUTH_SOCK),
	systemWritable: writes("/usr/probe-write"),
	projectWritable: writes(env.PROBE_WORK + "/.probe-write"),
	nonLoopbackInterfaces: Object.values(os.networkInterfaces()).flat().filter((one) => one && !one.internal).length
};
const [host, port] = String(env.PROBE_CANARY ?? "").split(":");
out.canaryReachable = host ? await connects(host, Number(port)) : null;
out.documentationAddressReachable = await connects("203.0.113.1", 80);
// The relay starts next to this script: give it a moment to listen.
out.translatorStatusThroughRelay = 0;
for (let attempt = 0; attempt < 20 && out.translatorStatusThroughRelay === 0; attempt += 1) {
	out.translatorStatusThroughRelay = await status();
	if (!out.translatorStatusThroughRelay) await new Promise((resolve) => setTimeout(resolve, 250));
}
console.log(JSON.stringify(out));
process.exit(0);
`;

/**
 * Judge the probe's answer.
 * @param {any} seen - The probe's JSON.
 * @returns {string[]} What is wrong (empty when the box is closed as intended).
 */
export function problems(seen) {
	const bad = [];
	if (seen.homeVisible) bad.push("the real home folder is visible");
	if (seen.checkoutVisible) bad.push("the repository checkout is visible");
	if (seen.sshAgentVariable) bad.push("SSH_AUTH_SOCK is set");
	if (seen.systemWritable) bad.push("/usr is writable");
	if (!seen.projectWritable) bad.push("the scratch project is not writable (the box is too closed to work)");
	if (seen.nonLoopbackInterfaces) bad.push(`${seen.nonLoopbackInterfaces} non-loopback network interface(s) exist`);
	if (seen.canaryReachable) bad.push("a listener on this machine's non-loopback address was reachable");
	if (seen.documentationAddressReachable) bad.push("a connection to a non-local address succeeded");
	if (seen.translatorStatusThroughRelay !== 200)
		bad.push(`the translator is not reachable through the in-box relay (status ${seen.translatorStatusThroughRelay})`);
	return bad;
}

/**
 * Open a TCP listener on this machine's first non-loopback IPv4 address, for the probe to try to reach.
 * @returns {Promise<{address: string|null, close: () => void}>} `address` is `ip:port`, or null when there is no such interface.
 */
export async function canary() {
	const ip = Object.values(os.networkInterfaces())
		.flat()
		.find((one) => one && !one.internal && one.family === "IPv4")?.address;
	if (!ip) return { address: null, close() {} };
	const server = net.createServer((socket) => socket.destroy());
	await new Promise((resolve) => server.listen(0, ip, resolve));
	return { address: `${ip}:${server.address().port}`, close: () => server.close() };
}
