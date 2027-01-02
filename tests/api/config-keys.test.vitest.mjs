/**
 * @fileoverview Unknown top-level config keys are reported once each as a `warning` event of kind `config`.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAll, make } from "../helpers/translator.mjs";
import { main } from "../../src/lib/cli.mjs";
import { createTranslator } from "../../src/index.mjs";

const scratch = path.resolve("tmp/config-keys-test");
let warned;

beforeEach(() => {
	rmSync(scratch, { recursive: true, force: true });
	mkdirSync(scratch, { recursive: true });
	warned = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
	await closeAll();
	vi.restoreAllMocks();
	rmSync(scratch, { recursive: true, force: true });
});

const base = { upstreams: [{ url: "http://a.test", backend: "vllm" }], detect: false };
const misplaced = 'Unknown config key "deferredTools" is ignored: it is a setting, so put it under "settings"';
const plain = (key) => `Unknown config key "${key}" is ignored`;

/** Start a translator and collect the `config` warnings its startup emitted. */
async function start(config) {
	const seen = [];
	const api = await make({
		...base,
		onEvent: (event) => {
			if (event.kind === "config") seen.push(event);
		},
		...config
	});
	return { api, seen };
}

describe("unknown top-level config keys", () => {
	it("tells that a setting name belongs under settings", async () => {
		const { api, seen } = await start({ deferredTools: true });
		expect(seen).toEqual([
			{ type: "warning", kind: "config", level: "warn", message: misplaced, time: expect.any(Number), key: "deferredTools" }
		]);
		expect(api.status().front).toBe("anthropic");
	});

	it("reports any other unknown key, including server and names inherited by objects", async () => {
		for (const key of ["foo", "server", "toString"]) {
			const { seen } = await start({ [key]: 1 });
			expect(seen.map((event) => [event.key, event.message])).toEqual([[key, plain(key)]]);
		}
	});

	it("escapes control characters of a key in the message and on the console", async () => {
		const key = "a\nb\u001b[31m";
		const { seen } = await start({ [key]: 1, logs: true });
		const message = 'Unknown config key "a\\nb\\u001b[31m" is ignored';
		expect(seen.map((event) => [event.key, event.message])).toEqual([[key, message]]);
		expect(warned.mock.calls).toEqual([[`[llm-translator] ${message}`]]);
	});

	it("emits one event for each of several keys", async () => {
		const { seen } = await start({ foo: 1, deferredTools: false, bar: null });
		expect(seen.map((event) => event.message)).toEqual([plain("foo"), misplaced, plain("bar")]);
	});

	it("says nothing about any known key", async () => {
		const known = {
			front: "anthropic",
			upstreams: base.upstreams,
			upstream: undefined,
			aliases: {},
			efforts: {},
			pool: {},
			settings: {},
			detect: false,
			detectTimeout: 10,
			transport: async () => new Response("{}"),
			logs: false,
			capture: false,
			events: true,
			silent: true,
			serverTools: [],
			slothlet: {}
		};
		const { seen } = await start(known);
		const single = await start({ upstreams: undefined, upstream: base.upstreams[0] });
		expect([...seen, ...single.seen]).toEqual([]);
	});

	it("skips an unknown key whose value is undefined", async () => {
		const { seen } = await start({ foo: undefined, deferredTools: undefined });
		expect(seen).toEqual([]);
	});

	it("calls no listener with events off, and still prints on the console when logs is on", async () => {
		const { seen } = await start({ foo: 1, events: false, logs: true });
		expect(seen).toEqual([]);
		expect(warned.mock.calls).toEqual([[`[llm-translator] ${plain("foo")}`]]);
	});

	it("writes the warning to the log file", async () => {
		const file = path.join(scratch, "run.log");
		await start({ deferredTools: true, logs: file });
		const events = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((event) => event.kind === "config");
		expect(events.map((event) => [event.key, event.message])).toEqual([["deferredTools", misplaced]]);
	});

	it("warns only about the misplaced setting of a CLI config file", async () => {
		const file = path.join(scratch, "config.json");
		writeFileSync(
			file,
			JSON.stringify({ ...base, aliases: {}, settings: {}, deferredTools: true, server: { host: "127.0.0.1", port: 0 } })
		);
		const errors = [];
		const io = { out: () => {}, err: (text) => errors.push(text), onSignal: (handler) => handler() };
		// Without the import hook slothlet loads src/ a second time outside vitest, and the merged coverage counts go wrong.
		const create = (config) => createTranslator({ ...config, slothlet: { import: (url) => import(url) } });
		await expect(main(["--config", file], {}, io, { version: "x", createTranslator: create })).resolves.toBe(0);
		expect(errors).toEqual([]);
		expect(warned.mock.calls).toEqual([[`[llm-translator] ${misplaced}`]]);
	});
});
