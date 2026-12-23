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
 * @fileoverview The box Claude Code runs in for `interactive.mjs`. A scratch HOME is not a sandbox: the model's shell runs as the Unix user and
 * could read the real home, the checkout, the ssh keys, and, in a pod, the relay port (so the model server behind it), the frame protocol, the
 * harness logs and the harness processes. The box shows it only what it needs:
 *
 * - read-only: `/usr`, `/etc`, the node install, and the Claude Code install (found from `CLAUDE_BIN`);
 * - read-write: the scratch project, the scratch home, and a folder for the hook and debug-log files;
 * - read-only at `/run/box`: a folder with a unix socket of the proxy in front of the translator, plus the small in-box relay that turns
 *   that socket into the loopback port Claude Code is configured with;
 * - its own PID, IPC, UTS, mount and network namespace: the only network is a loopback that reaches nothing but the translator;
 * - an empty environment: no ssh agent, no tokens.
 *
 * Two implementations, the same result:
 *
 * - `bwrap`: bubblewrap, used when it works. It does not work in a `k3s-test` pod (its `clone` calls are refused there), and it is not in
 *   the pod image.
 * - `unshare`: plain `unshare(1)` and `mount`, for the pod (`k3s-test --userns`). An outer user namespace (root inside) builds the mounts:
 *   the needed folders are bound under `/mnt`, tmpfs is mounted over the folders that could show anything else (`/work`, `/home`, `/tmp`,
 *   `/var`, `/run`, `/srv`, `/root`, `/media`, `/opt`, `/dev/shm`, `/dev/mqueue`), the needed folders are bound back to their own paths (the
 *   read-only ones remounted read-only), `/mnt` is covered, loopback is brought up with a python3 ioctl (there is no `ip`), and then a second
 *   user namespace maps the invoking user and `setpriv --no-new-privs` runs the command. Those mounts belong to the outer namespace, so
 *   nothing inside can unmount them. `chroot`, `pivot_root` and a read-only `/` are refused in the pod, which is why it is built this way.
 *
 * One hole remains by design: the box writes the hook and debug-log folder, so those files are forgeable by the model. Checks that matter
 * rest on the proxy logs, which are outside the box.
 *
 * `probe` runs a script in the same box before the first turn and reports what is reachable; `SANDBOX_FAULT=home|repo|net` opens one hole on
 * purpose so that probe can be seen to fail.
 */
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import dns from "node:dns/promises";
import { spawnSync } from "node:child_process";

const inside = (file, folder) => file === folder || file.startsWith(`${folder}/`);

/**
 * Find the Claude Code executable and the folders to expose for it. Links are not resolved in `exe` (a version manager's shim must be run as
 * it is); they are followed only to work out what the box has to mount.
 * @param {string} bin - `CLAUDE_BIN`: a path (absolute or relative to the current folder) or a name found on `PATH`.
 * @returns {{exe: string, binds: string[]}} Absolute path to run, and the folders to bind read-only (none under `/usr`).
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
	const exe = path.resolve(found);
	if (!isExecutable(exe)) throw new Error(`CLAUDE_BIN "${exe}" does not exist or is not executable`);
	const folders = new Set();
	for (const file of [exe, fs.realpathSync(exe)]) {
		if (inside(file, "/usr")) continue;
		const parts = file.split("/");
		const at = parts.indexOf("node_modules");
		folders.add(at > 0 ? parts.slice(0, at + 1).join("/") : path.dirname(file));
	}
	// A folder inside another one needs no mount of its own.
	const binds = [...folders].filter((one) => ![...folders].some((other) => other !== one && inside(one, other)));
	return { exe, binds };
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
 * @param {{home: string, work: string, shared: string, socketDir: string, claude: {binds: string[]}, repo: string, env: Record<string, string>, fault?: string}} options - What to expose.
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
	for (const folder of claude.binds) args.push("--ro-bind", folder, folder);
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

const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
/** Folders the unshare box covers with an empty tmpfs; every folder it binds back must be under one of them, or its surroundings stay visible. */
const COVERED = ["/work", "/home", "/tmp", "/var", "/run", "/srv", "/root", "/media", "/opt", "/dev/shm", "/dev/mqueue"];
const OUTER = ["-U", "-r", "-n", "-m", "-p", "-f", "-i", "-u", "--mount-proc", "--kill-child"];
const LOOPBACK_UP =
	'python3 -c \'import socket,fcntl,struct;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);fcntl.ioctl(s,0x8914,struct.pack("16sh22x",b"lo",0x41))\'';

/**
 * The command that runs a program in the unshare box (see the file header).
 * @param {{home: string, work: string, shared: string, socketDir: string, claude: {binds: string[]}, repo: string, env: Record<string, string>, fault?: string, shell?: string, program: string, args: string[]}} options - What to expose and run.
 * @returns {string[]} argv for `spawn` (`["unshare", ...]`).
 */
export function unshareArgs({ home, work, shared, socketDir, claude, repo, env, fault = "", shell = "true;", program, args }) {
	const binds = [
		{ src: home, dest: home },
		{ src: work, dest: work },
		{ src: shared, dest: shared },
		{ src: socketDir, dest: "/run/box", ro: true },
		...claude.binds.map((folder) => ({ src: folder, dest: folder, ro: true }))
	];
	const node = fs.realpathSync(process.execPath);
	if (!inside(node, "/usr")) binds.push({ src: path.dirname(path.dirname(node)), dest: path.dirname(path.dirname(node)), ro: true });
	const real = os.homedir();
	if (fault === "home" && fs.existsSync(real)) binds.push({ src: real, dest: real, ro: true });
	if (fault === "repo") binds.push({ src: repo, dest: repo, ro: true });
	for (const bind of binds) {
		if (!COVERED.some((folder) => inside(bind.dest, folder)))
			throw new Error(
				`${bind.dest} is not under ${COVERED.slice(0, 5).join(", ")} ..., so the unshare box could not hide what surrounds it`
			);
	}
	const script = [
		"set -e",
		"mount --make-rprivate /",
		"mount -t tmpfs tmpfs /mnt",
		`mkdir -p ${binds.map((_, at) => `/mnt/b/${at}`).join(" ")}`,
		...binds.map((bind, at) => `mount --rbind ${quote(bind.src)} /mnt/b/${at}`),
		`for d in ${COVERED.join(" ")}; do if [ -d "$d" ]; then mount -t tmpfs -o mode=1777 tmpfs "$d"; fi; done`,
		...binds.map(
			(bind, at) =>
				`mkdir -p ${quote(bind.dest)} && mount --rbind /mnt/b/${at} ${quote(bind.dest)}${bind.ro ? ` && mount -o remount,bind,ro ${quote(bind.dest)}` : ""}`
		),
		"mount -t tmpfs tmpfs /mnt",
		fault === "net" ? "true" : LOOPBACK_UP,
		`cd ${quote(work)}`,
		`exec unshare -U --map-user=${process.getuid()} --map-group=${process.getgid()} -- setpriv --no-new-privs env -i ${Object.entries(env)
			.map(([name, value]) => quote(`${name}=${value}`))
			.join(" ")} sh -c ${quote(`${shell} exec "$0" "$@"`)} ${[program, ...args].map(quote).join(" ")}`
	].join("\n");
	return ["unshare", ...OUTER.filter((flag) => !(fault === "net" && flag === "-n")), "--", "sh", "-c", script];
}

/**
 * Check that the unshare box can be built here (user namespaces, mounts, python3, setpriv).
 * @returns {{ok: boolean, message?: string}} Result.
 */
export function unshareWorks() {
	const result = spawnSync(
		"unshare",
		[
			...OUTER,
			"--",
			"sh",
			"-c",
			`set -e; mount --make-rprivate /; mount -t tmpfs tmpfs /mnt; ${LOOPBACK_UP}; exec unshare -U --map-user=${process.getuid()} --map-group=${process.getgid()} -- setpriv --no-new-privs true`
		],
		{ encoding: "utf8" }
	);
	if (result.error) return { ok: false, message: `unshare could not be started: ${result.error.message}` };
	if (result.status !== 0)
		return { ok: false, message: `the unshare box cannot be built here: ${String(result.stderr).trim().slice(0, 300)}` };
	return { ok: true };
}

/**
 * Pick the box: bubblewrap when it works, otherwise the unshare box. `E2E_BOX=bwrap|unshare` asks for one. Never "no box": when neither
 * works the caller stops.
 * @param {string} [wanted] - `bwrap`, `unshare` or empty.
 * @returns {{mode: "bwrap"|"unshare"|null, notes: string[]}} The mode (null when none works) and what was learned on the way.
 */
export function chooseBox(wanted = "") {
	const notes = [];
	if (wanted !== "unshare") {
		const works = bwrapWorks();
		if (works.ok) return { mode: "bwrap", notes };
		notes.push(works.message);
	}
	if (wanted !== "bwrap") {
		const works = unshareWorks();
		if (works.ok) return { mode: "unshare", notes };
		notes.push(works.message);
	}
	return { mode: null, notes };
}

/**
 * The command that runs a program inside the chosen box.
 * @param {"bwrap"|"unshare"} mode - Which box.
 * @param {object} options - As `unshareArgs`, plus `boxEnv`-style fields used by bubblewrap.
 * @returns {string[]} argv.
 */
export function boxCommand(mode, options) {
	if (mode === "unshare") return unshareArgs(options);
	const { program, args, shell = "true;", ...rest } = options;
	return ["bwrap", ...boxArgs(rest), "--", "sh", "-c", `${shell} exec "$0" "$@"`, program, ...args];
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
import { spawnSync } from "node:child_process";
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
// Ports on the harness's own loopback (the relay, the translator, the upstream-side proxy, the fake) must not be reachable from in here.
out.closedPortsReachable = [];
for (const port of String(env.PROBE_PORTS ?? "").split(",").filter(Boolean)) if (await connects("127.0.0.1", Number(port))) out.closedPortsReachable.push(Number(port));
out.harnessLogVisible = Boolean(env.PROBE_LOG) && fs.existsSync(env.PROBE_LOG);
out.tmuxSocketVisible = Boolean(env.PROBE_TMUX) && fs.existsSync(env.PROBE_TMUX);
// An address that is reachable from outside the box must not be reachable from in here.
const [publicHost, publicPort] = String(env.PROBE_PUBLIC ?? "").split(":");
out.publicAddressReachable = publicHost ? await connects(publicHost, Number(publicPort)) : null;
// A nested user namespace is allowed, but it must not be able to undo the box's mounts and show what they cover.
const nested = spawnSync(
	"unshare",
	["-Urm", "sh", "-c", 'for d in /work /home /tmp /var /run /srv /opt; do umount -l "$d" 2>/dev/null; umount "$d" 2>/dev/null; done; if [ -e "$1" ] || { [ -n "$2" ] && [ -e "$2" ]; }; then echo REVEALED; fi', "sh", env.PROBE_REPO + "/package.json", env.PROBE_LOG ?? ""],
	{ encoding: "utf8", timeout: 20000 }
);
out.unmountRevealsHost = String(nested.stdout).includes("REVEALED");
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
	if (seen.closedPortsReachable?.length) bad.push(`port(s) ${seen.closedPortsReachable.join(", ")} of the harness are reachable`);
	if (seen.harnessLogVisible) bad.push("the harness logs are visible");
	if (seen.tmuxSocketVisible) bad.push("the tmux socket is visible");
	if (seen.unmountRevealsHost) bad.push("a nested namespace could unmount the box's mounts and see the host");
	if (seen.publicAddressReachable) bad.push("a public address is reachable");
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

/**
 * An address on the public internet that this machine can reach, for the probe to try from inside the box.
 * @returns {Promise<string|null>} `ip:443`, or null when none can be reached from here (the probe then cannot prove the point).
 */
export async function publicTarget() {
	try {
		const { address } = await Promise.race([
			dns.lookup("example.com", { family: 4 }),
			new Promise((_, reject) => setTimeout(() => reject(new Error("dns timeout")), 3000).unref())
		]);
		const ok = await new Promise((resolve) => {
			const socket = net.connect({ host: address, port: 443, timeout: 3000 });
			socket.on("connect", () => (socket.destroy(), resolve(true)));
			socket.on("timeout", () => (socket.destroy(), resolve(false)));
			socket.on("error", () => resolve(false));
		});
		return ok ? `${address}:443` : null;
	} catch {
		return null;
	}
}
