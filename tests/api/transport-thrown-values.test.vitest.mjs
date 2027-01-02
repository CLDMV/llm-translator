/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/api/transport-thrown-values.test.vitest.mjs
 *	@Date: 2027-01-01T16:22:19-08:00 (1798849339)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-01T16:24:19-08:00 (1798849459)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A transport (or anything else) that rejects with something other than an Error is handled like one that rejects with an Error:
 * 502 `upstream_unreachable`, failover, the endpoint marked as failed, and the same wording wherever the reason is shown.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as aws from "../../src/lib/aws-credentials.mjs";
import * as google from "../../src/lib/google-auth.mjs";
import { weave } from "../../src/lib/fanout.mjs";
import { create as createEvents, emit, on, open } from "../../src/lib/events.mjs";
import { deliver } from "../../src/lib/usage.mjs";
import { codeExecution } from "../../src/lib/codeexec.mjs";
import { searxng } from "../../src/lib/websearch.mjs";
import { execute } from "../../src/lib/servertools.mjs";
import { prepare as prepareMcp } from "../../src/lib/mcptools.mjs";
import { prepare as prepareImages } from "../../src/lib/gemini-images.mjs";
import { load, reset as resetAudio } from "../../src/lib/gemini-audio.mjs";
import { resolve as resolveDocuments } from "../../src/lib/document-urls.mjs";
import { fetchUrl } from "../../src/lib/fetch-url.mjs";
import { NO_REASON, thrown } from "../../src/lib/errors.mjs";
import { completion } from "../helpers/fake-server.mjs";
import { closeAll, collect, fakeTransport, make } from "../helpers/translator.mjs";
import { serviceAccount } from "../helpers/google.mjs";

const dirs = [];
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	resetAudio();
	await closeAll();
	aws.reset();
	google.reset();
	while (dirs.length > 0) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

const scratch = () => {
	fs.mkdirSync(path.join(process.cwd(), "tmp"), { recursive: true });
	const dir = fs.mkdtempSync(path.join(process.cwd(), "tmp", "thrown-"));
	dirs.push(dir);
	return dir;
};

// [name, rejection value, reason the client reads]
const values = [
	["null", null, NO_REASON],
	["undefined", undefined, NO_REASON],
	["an empty string", "", NO_REASON],
	["a string", "socket closed", "socket closed"],
	["zero", 0, "0"],
	["a plain object", { detail: "gone" }, NO_REASON],
	["an object with only a code", { code: "gone" }, "gone"],
	[
		"an object whose message getter throws",
		{
			get message() {
				throw new Error("no");
			}
		},
		NO_REASON
	],
	["an Error with an empty message", new Error(""), NO_REASON],
	["an Error", new Error("boom"), "boom"]
];

const hello = { model: "m", max_tokens: 16, messages: [{ role: "user", content: "hi" }] };
const host = (url) => new URL(url).hostname.replace(".test", "");
const reject = (value) => () => Promise.reject(value);
const unreachable = (name, reason) => `Could not reach the upstream (${name}): ${reason}`;

/** A translator over fake vLLM endpoints, each answering with `handlers[name]`. */
async function farm(handlers, config = {}) {
	const transport = fakeTransport((url, init) => handlers[host(url)](init, url));
	const api = await make({
		upstreams: Object.keys(handlers).map((name) => ({
			name,
			url: `http://${name}.test`,
			backend: "vllm",
			models: ["m"],
			settings: { topK: false }
		})),
		transport,
		detect: false,
		...config,
		pool: { healthInterval: 0, ...config.pool }
	});
	return { api, transport };
}
const healthy = (api, name) => api.endpoint.status().endpoints.find((entry) => entry.name === name).healthy;
const watch = (api) => {
	const seen = [];
	api.events.on("*", (event) => seen.push(event));
	return seen;
};

describe.each(values)("a transport that rejects with %s", (_name, value, reason) => {
	describe.each(["anthropic", "openai"])("on the %s front", (front) => {
		it.each([false, true])("answers 502 upstream_unreachable (stream: %s)", async (stream) => {
			const { api } = await farm({ a: reject(value) }, { front });
			const seen = watch(api);
			const reply = await api.send({ ...hello, stream });
			expect(reply.status).toBe(502);
			expect(reply.body.error.message).toBe(unreachable("a", reason));
			if (front === "openai") expect(reply.body.error.code).toBe("upstream_unreachable");
			expect(healthy(api, "a")).toBe(false);
			expect(seen.filter((event) => event.type === "error").map((event) => [event.kind, event.message])).toEqual([
				["transport", unreachable("a", reason)]
			]);
		});

		it("fails over to the next upstream and marks the first as failed", async () => {
			const { api, transport } = await farm({ a: reject(value), b: () => ({ body: completion("from b") }) }, { front });
			const seen = watch(api);
			const reply = await api.send(hello);
			expect(reply.status).toBe(200);
			expect(transport.calls.map((call) => host(call.url))).toEqual(["a", "b"]);
			expect(healthy(api, "a")).toBe(false);
			expect(seen.find((event) => event.type === "failover")).toMatchObject({ from: "a", to: "b", reason: unreachable("a", reason) });
		});

		it("is answered with 502 by the server", async () => {
			const { api } = await farm({ a: reject(value) }, { front });
			const server = await api.server.start({ port: 0, front });
			const url = front === "openai" ? "/v1/chat/completions" : "/v1/messages";
			const res = await fetch(new URL(url, server.url), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(hello)
			});
			expect(res.status).toBe(502);
			expect((await res.json()).error.message).toBe(unreachable("a", reason));
		});
	});

	it("is passed on as it is when the caller aborted", async () => {
		const abort = new AbortController();
		const { api, transport } = await farm({
			a: () => {
				abort.abort();
				return Promise.reject(value);
			},
			b: () => ({ body: completion("never") })
		});
		await expect(api.send(hello, { signal: abort.signal })).rejects.toBe(value);
		expect(transport.calls).toHaveLength(1);
		expect(healthy(api, "a")).toBe(true);
	});

	it("fails over for embeddings, and reads the same reason when nothing is left", async () => {
		const vector = { object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1] }], model: "m" };
		const body = { model: "m", input: "hi" };
		const first = await farm({ a: reject(value), b: () => ({ body: vector }) }, { front: "openai" });
		expect((await first.api.embeddings.send(body)).status).toBe(200);
		expect(healthy(first.api, "a")).toBe(false);
		const alone = await farm({ a: reject(value) }, { front: "openai" });
		const reply = await alone.api.embeddings.send(body);
		expect(reply.status).toBe(502);
		expect(reply.body.error).toMatchObject({ code: "upstream_unreachable", message: unreachable("a", reason) });
	});

	it("ends a woven stream with an error chunk", async () => {
		const failing = {
			[Symbol.asyncIterator]: () => ({ next: () => Promise.reject(value) })
		};
		const trip = vi.fn();
		const out = await collect(weave([failing], () => {}, trip));
		expect(trip).toHaveBeenCalledWith(0);
		expect(out).toEqual([
			{ data: { error: { message: thrown(value).message, type: "server_error", param: null, code: null } } },
			{ data: "[DONE]" }
		]);
	});

	it("ends an n=2 stream from Cohere's Compatibility API with an error chunk", async () => {
		const transport = fakeTransport(
			() =>
				new Response(new ReadableStream({ pull: (controller) => controller.error(value) }), {
					headers: { "content-type": "text/event-stream" }
				})
		);
		const api = await make({
			front: "openai",
			upstreams: [{ url: "https://cohere.test", backend: "cohere", models: ["m"] }],
			transport,
			detect: false
		});
		const reply = await api.send({ ...hello, n: 2, stream: true });
		expect(reply.status).toBe(200);
		const out = await collect(reply.stream);
		expect(transport.calls).toHaveLength(2);
		expect(out.at(-1)).toEqual({ data: "[DONE]" });
		expect(out.at(-2).data.error.message).toBe(thrown(value).message);
	});

	it("puts the reason in the result of a batch request that throws", async () => {
		const api = await make({
			front: "openai",
			upstreams: [{ url: "http://a.test", backend: "vllm", api: "openai", models: ["m"] }],
			detect: false,
			pool: { healthInterval: 0 },
			transport: async () => ({
				ok: true,
				status: 200,
				headers: new Headers({ "content-type": "application/json" }),
				text: reject(value),
				json: reject(value)
			})
		});
		const made = await api.batches.create({ requests: [{ custom_id: "one", params: hello }] }, { front: "anthropic" });
		await vi.waitFor(async () => expect((await api.batches.get(made.id, { front: "anthropic" })).processing_status).toBe("ended"), {
			timeout: 5000,
			interval: 5
		});
		const row = JSON.parse((await api.batches.results(made.id, { front: "anthropic" })).trim());
		expect(row.result).toMatchObject({ type: "errored", error: { error: { message: reason } } });
	});

	it("fails a batch whose output file cannot be written", async () => {
		const original = Buffer.from.bind(Buffer);
		vi.spyOn(Buffer, "from").mockImplementation((data, ...rest) => {
			if (typeof data === "string" && data.includes("batch_req_")) throw value;
			return original(data, ...rest);
		});
		const { api } = await farm({ a: () => ({ body: completion("ok") }) }, { front: "openai" });
		const file = await api.files.create(
			{
				filename: "in.jsonl",
				data: original(JSON.stringify({ custom_id: "one", method: "POST", url: "/v1/chat/completions", body: hello })),
				type: "application/jsonl",
				fields: { purpose: "batch" }
			},
			{ front: "openai" }
		);
		const made = await api.batches.create(
			{ input_file_id: file.id, endpoint: "/v1/chat/completions", completion_window: "24h" },
			{ front: "openai" }
		);
		await vi.waitFor(async () => expect((await api.batches.get(made.id, { front: "openai" })).status).toBe("failed"), {
			timeout: 5000,
			interval: 5
		});
		const failed = await api.batches.get(made.id, { front: "openai" });
		expect(failed.errors.data[0].message).toBe(reason);
	});

	it("reports a batch that breaks inside the runner", async () => {
		const original = JSON.stringify.bind(JSON);
		vi.spyOn(JSON, "stringify").mockImplementation((data, ...rest) => {
			if (data?.id?.startsWith?.("msgbatch_") && data.at?.ended) throw value;
			return original(data, ...rest);
		});
		const { api } = await farm(
			{ a: () => ({ body: completion("ok") }) },
			{ front: "openai", settings: { batches: { store: "disk", dir: scratch() } } }
		);
		const seen = watch(api);
		const made = await api.batches.create({ requests: [{ custom_id: "one", params: hello }] }, { front: "anthropic" });
		await vi.waitFor(() => expect(seen.some((event) => event.kind === "batch")).toBe(true), { timeout: 5000, interval: 5 });
		expect(seen.find((event) => event.kind === "batch").message).toBe(`Batch ${made.id} failed: ${reason}`);
	});

	it("is the reason a health probe gives", async () => {
		const answered = () => ({ body: completion("ok") });
		const { api } = await farm(
			{ a: (init, url) => (url.endsWith("/health") ? Promise.reject(value) : answered()), b: answered },
			{ pool: { healthInterval: 60000 } }
		);
		const seen = watch(api);
		expect((await api.send(hello)).status).toBe(200);
		expect(seen.find((event) => event.type === "health")).toMatchObject({
			endpoint: "a",
			reason: reason === NO_REASON ? "no answer" : reason
		});
	});

	it("is a 502 credentials error for AWS SSO, STS and container requests", async () => {
		const home = scratch();
		const now = () => Date.parse("2030-01-01T00:00:00Z");
		const write = (name, text) => {
			const file = path.join(home, name);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, text);
			return file;
		};
		const env = {
			HOME: home,
			AWS_SHARED_CREDENTIALS_FILE: write("credentials", "[base]\naws_access_key_id = A\naws_secret_access_key = S\n"),
			AWS_CONFIG_FILE: write(
				"config",
				[
					"[profile sso]\nsso_start_url = https://example.com/start\nsso_region = us-east-1\nsso_account_id = 1\nsso_role_name = R",
					"[profile stale]\nsso_session = work\nsso_account_id = 1\nsso_role_name = R",
					"[sso-session work]\nsso_start_url = https://example.com/start\nsso_region = us-east-1",
					"[profile role]\nrole_arn = arn:aws:iam::1:role/x\nsource_profile = base"
				].join("\n")
			),
			AWS_EC2_METADATA_DISABLED: "true"
		};
		const cache = (key, login) => write(`.aws/sso/cache/${createHash("sha1").update(key).digest("hex")}.json`, JSON.stringify(login));
		cache("https://example.com/start", { accessToken: "T", expiresAt: "2030-01-02T00:00:00Z" });
		cache("work", {
			accessToken: "T",
			expiresAt: "2029-01-01T00:00:00Z",
			refreshToken: "R",
			clientId: "c",
			clientSecret: "s",
			registrationExpiresAt: "2031-01-01T00:00:00Z"
		});
		const ask = (options) => aws.chained({ transport: reject(value), now, env, ...options });
		for (const [options, start] of [
			[{ profile: "sso" }, "AWS SSO credentials request failed: "],
			[{ profile: "stale" }, "AWS SSO token refresh failed: "],
			[{ profile: "role" }, "AWS STS AssumeRole request failed: "],
			[{ env: { ...env, AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://localhost:9/creds" } }, "AWS container credentials request to "]
		]) {
			aws.reset();
			const failure = ask(options);
			await expect(failure).rejects.toMatchObject({ status: 502, message: expect.stringContaining(start) });
			await expect(failure).rejects.toMatchObject({ message: expect.stringContaining(reason) });
		}
	});

	it("is a 502 credentials error for a Google token request", async () => {
		const failure = google.token({
			settings: { credentials: serviceAccount("https://token.test/token") },
			transport: reject(value),
			env: { CLOUDSDK_CONFIG: scratch() }
		});
		await expect(failure).rejects.toMatchObject({
			status: 502,
			message: `Google token request to https://token.test/token failed: ${reason}`
		});
	});
});

it("keeps the type of a thrown value in a woven stream", async () => {
	const failing = {
		[Symbol.asyncIterator]: () => ({ next: () => Promise.reject({ type: "rate_limit_error" }) })
	};
	const out = await collect(
		weave(
			[failing],
			() => {},
			() => {}
		)
	);
	expect(out[0].data.error.type).toBe("rate_limit_error");
});

it("gives the code of a connection that every address refused", async () => {
	// What Node rejects with when a name has an IPv4 and an IPv6 address and both refuse.
	const refused = Object.assign(new AggregateError([new Error("one"), new Error("two")], ""), { code: "ECONNREFUSED" });
	const { api } = await farm({ a: reject(refused) });
	const reply = await api.send(hello);
	expect(reply.status).toBe(502);
	expect(reply.body.error.message).toBe(unreachable("a", "ECONNREFUSED"));
});

it.each([
	["a boolean", false, "false"],
	["a bigint", 7n, "7"],
	["a symbol", Symbol("gone"), "Symbol(gone)"],
	["a value whose code is not a string", { code: 7 }, NO_REASON]
])("words %s", (_name, value, message) => {
	expect(thrown(value, NO_REASON).message).toBe(message);
});

it.each([
	["null", null],
	["a plain object", { detail: "gone" }]
])("words the exception event of %s thrown inside a send", async (_name, value) => {
	const api = await make({
		upstreams: [{ url: "http://a.test", backend: "vllm", models: ["m"] }],
		detect: false,
		pool: { healthInterval: 0 },
		transport: async () => ({
			ok: true,
			status: 200,
			headers: new Headers({ "content-type": "application/json" }),
			text: reject(value),
			json: reject(value)
		})
	});
	const seen = watch(api);
	await expect(api.send(hello)).rejects.toBe(value);
	expect(seen.find((event) => event.kind === "exception").message).toBe(NO_REASON);
});

it("ends a woven stream when reading the thrown value's type throws", async () => {
	const value = {
		get type() {
			throw new Error("no");
		}
	};
	const out = await collect(
		weave(
			[{ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(value) }) }],
			() => {},
			() => {}
		)
	);
	expect(out[0].data.error).toMatchObject({ type: "server_error", message: "Upstream stream failed" });
	expect(out[1]).toEqual({ data: "[DONE]" });
});

describe.each(["anthropic", "openai"])("the server's error handler on the %s front", (front) => {
	const path_ = front === "openai" ? "/v1/chat/completions" : "/v1/messages";
	const post = async (value) => {
		const api = await make({
			front,
			upstreams: [{ url: "http://a.test", backend: "vllm", models: ["m"] }],
			detect: false,
			pool: { healthInterval: 0 },
			transport: async () => ({
				ok: true,
				status: 200,
				headers: new Headers({ "content-type": "application/json" }),
				text: reject(value),
				json: reject(value)
			})
		});
		const seen = watch(api);
		const server = await api.server.start({ port: 0, front });
		const res = await fetch(new URL(path_, server.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(hello)
		});
		return { res, body: await res.json(), route: seen.find((event) => event.kind === "route") };
	};
	const shape = front === "openai" ? { error: { message: "Internal server error" } } : { type: "error" };

	it.each([
		["null", null, NO_REASON],
		["undefined", undefined, NO_REASON],
		["a plain object", { detail: "secret" }, NO_REASON],
		["a string", "secret text", "secret text"]
	])("answers 500 without the thrown text for %s, and reports it", async (_name, value, message) => {
		const { res, body, route } = await post(value);
		expect(res.status).toBe(500);
		expect(body).toMatchObject(shape);
		expect(body.error.message).toBe("Internal server error");
		expect(JSON.stringify(body)).not.toContain("secret");
		expect(route).toMatchObject({ message, status: 500 });
	});

	it.each([
		["no message", { statusCode: 400 }, "Request failed"],
		["a message", { statusCode: 400, message: "too big" }, "too big"]
	])("answers a 4xx with a message for a value with %s", async (_name, value, message) => {
		const { res, body } = await post(value);
		expect(res.status).toBe(400);
		expect(body.error.message).toBe(message);
	});
});

describe.each([
	["null", null],
	["a plain object", { detail: "gone" }]
])("a thrown %s elsewhere", (_name, value) => {
	it("is worded when a stream fails after it started", async () => {
		const api = await make({
			front: "openai",
			upstreams: [{ url: "http://a.test", backend: "vllm", api: "openai", models: ["m"] }],
			detect: false,
			pool: { healthInterval: 0 },
			transport: async () =>
				new Response(new ReadableStream({ pull: (controller) => controller.error(value) }), {
					headers: { "content-type": "text/event-stream" }
				})
		});
		const seen = watch(api);
		const server = await api.server.start({ port: 0, front: "openai" });
		const res = await fetch(new URL("/v1/chat/completions", server.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...hello, stream: true })
		});
		await res.text();
		expect(seen.find((event) => event.kind === "route").message).toBe(NO_REASON);
	});

	it("is worded when the authorize hook throws it", async () => {
		const { api } = await farm({ a: () => ({ body: completion("ok") }) });
		const seen = watch(api);
		const server = await api.server.start({ port: 0, authorize: reject(value) });
		const res = await fetch(new URL("/v1/messages", server.url), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(hello)
		});
		expect(res.status).toBe(401);
		expect(seen.find((event) => event.kind === "route").message).toBe(NO_REASON);
	});

	it("is worded when an event listener fails", () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		const state = { events: createEvents(), warned: new Set() };
		open(state.events, true);
		on(state.events, "error", () => {
			throw value;
		});
		emit({ config: {}, state }, { type: "error", level: "info", message: "x" });
		expect(warned).toHaveBeenCalledWith(`[llm-translator] Event listener for "error" failed: ${NO_REASON}`);
	});

	it("is worded when onUsage throws or rejects", async () => {
		const said = [];
		const warn = (message) => said.push(message);
		deliver(
			{},
			() => {
				throw value;
			},
			warn
		);
		deliver({}, reject(value), warn);
		await vi.waitFor(() => expect(said).toHaveLength(2), { timeout: 5000, interval: 5 });
		expect(said.sort()).toEqual([`onUsage rejected: ${NO_REASON}`, `onUsage threw: ${NO_REASON}`]);
	});

	it("is worded when listing an MCP server's tools fails", async () => {
		const server = { label: "docs", ready: Promise.resolve(), client: { list: reject(value) } };
		const { prefix } = await prepareMcp({
			plan: { servers: [server], names: new Map() },
			tools: new Map(),
			hosted: new Map(),
			messages: [],
			signal: undefined,
			announce: () => {}
		});
		expect(prefix[0].error).toBe(NO_REASON);
	});

	it("is worded when the code execution sandbox or the file store fails", async () => {
		const tool = { type: "code_execution_20250522", name: "code_execution" };
		const details = { tool, name: "code_execution" };
		const failing = codeExecution({ sandbox: { name: "fake", run: reject(value) } });
		await expect(failing.run({ code: "1" }, details)).rejects.toMatchObject({ code: "unavailable", message: NO_REASON });
		const producing = codeExecution({
			sandbox: { name: "fake", run: async () => ({ files: [{ data: "aGk=" }] }) }
		});
		await expect(producing.run({ code: "1" }, { ...details, files: { put: reject(value) } })).rejects.toMatchObject({
			code: "unavailable",
			message: NO_REASON
		});
	});

	it("is worded when a SearXNG request fails", async () => {
		vi.stubGlobal("fetch", reject(value));
		await expect(searxng({ url: "http://search.test" }).search("q", { count: 1 })).rejects.toMatchObject({
			message: `SearXNG request failed: ${NO_REASON}`
		});
	});

	it("is worded when a server tool's executor fails", async () => {
		const said = [];
		const tool = { type: "web_search_20250305", name: "web_search" };
		const plan = { tools: new Map([["web_search", { tool, executor: { run: reject(value) } }]]) };
		await execute({ name: "web_search", input: {} }, plan, {
			used: new Map(),
			counts: {},
			context: {},
			announce: (spec) => said.push(spec)
		});
		expect(said[0]).toMatchObject({ kind: "unavailable", message: `web_search failed: ${NO_REASON}` });
	});

	it("is worded when an image cannot be fetched", async () => {
		const said = [];
		await prepareImages(
			{ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.gif" } }] }] },
			{ options: {}, report: (event) => said.push(event), fetch: reject(value) }
		);
		expect(said[0].message).toContain(NO_REASON);
	});

	it("is worded when an audio encoder cannot be loaded", async () => {
		await expect(load("mp3", reject(value))).rejects.toMatchObject({ message: expect.stringContaining(NO_REASON) });
	});

	it("is worded when a document cannot be fetched", async () => {
		const said = [];
		const document = { type: "document", source: { type: "url", url: "https://example.com/a.pdf" } };
		await resolveDocuments(
			{ messages: [{ role: "user", content: [document] }] },
			{ options: {}, report: (event) => said.push(event), fetch: reject(value) }
		);
		expect(said[0].message).toContain(NO_REASON);
	});

	it("is worded when a download fails in the lookup, on the connection or by the caller's abort", async () => {
		const url = "https://files.example.com/a.pdf";
		const options = { allow: ["*"], maxBytes: 100, maxRedirects: 0, timeout: 5000, allowPrivate: true, types: ["application/pdf"] };
		await expect(fetchUrl(url, options, { lookup: reject(value) })).rejects.toMatchObject({
			kind: "dns",
			detail: `lookup of files.example.com: ${NO_REASON}`
		});
		const request = () => {
			throw value;
		};
		await expect(
			fetchUrl(url, options, { lookup: async () => [{ address: "10.0.0.10", family: 4 }], modules: { https: { request } } })
		).rejects.toMatchObject({ kind: "network", detail: NO_REASON });
		const abort = new AbortController();
		const pending = fetchUrl(url, { ...options, signal: abort.signal }, { lookup: () => new Promise(() => {}) });
		abort.abort(value);
		await expect(pending).rejects.toMatchObject({ kind: "network", detail: NO_REASON });
	});
});

/** Values whose getters throw, which a logger cannot write out. */
const hostile = () => {
	const value = {};
	for (const name of ["message", "stack", "code", "type", "statusCode", "name", "msg"])
		Object.defineProperty(value, name, {
			enumerable: true,
			get() {
				throw new Error(`secret ${name}`);
			}
		});
	return value;
};

describe.each(["anthropic", "openai"])("what a route throws on the %s front", (front) => {
	describe.each([
		["on", true],
		["off", false]
	])("with the server's logging %s", (_label, logging) => {
		const path_ = front === "openai" ? "/v1/chat/completions" : "/v1/messages";
		const serve = async (transport, options = {}) => {
			const api = await make({
				front,
				upstreams: [{ url: "http://a.test", backend: "vllm", api: "openai", models: ["m"] }],
				detect: false,
				pool: { healthInterval: 0 },
				transport
			});
			const seen = watch(api);
			const lines = [];
			const logger = logging ? { stream: { write: (line) => lines.push(line) } } : false;
			const server = await api.server.start({ port: 0, front, logger, ...options });
			const post = async (body = hello) => {
				const res = await fetch(new URL(path_, server.url), {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body)
				});
				return { res, text: await res.text(), route: seen.find((event) => event.kind === "route") };
			};
			return { post, lines };
		};
		const failingBody = (value) => async () => ({
			ok: true,
			status: 200,
			headers: new Headers({ "content-type": "application/json" }),
			text: reject(value),
			json: reject(value)
		});
		const internal = (text) => {
			const body = JSON.parse(text);
			expect(body.error.message).toBe("Internal server error");
			if (front === "anthropic") expect(body.type).toBe("error");
			else expect(body.error).toHaveProperty("type");
			expect(text).not.toContain("secret");
		};

		it.each([
			["a string", "abc"],
			["a number written as a string", "400"],
			["NaN", NaN],
			["0", 0],
			["-1", -1],
			["99", 99],
			["200", 200],
			["399", 399],
			["400.5", 400.5],
			["600", 600],
			["999", 999],
			["an object", {}],
			["a symbol", Symbol("s")]
		])("answers 500 and reports it for a statusCode that is %s", async (_name, statusCode) => {
			const { post } = await serve(failingBody({ statusCode, message: "secret" }));
			const { res, text, route } = await post();
			expect(res.status).toBe(500);
			internal(text);
			expect(route).toMatchObject({ message: "secret", status: 500 });
		});

		it.each([400, 499, 599])("keeps a statusCode of %s", async (statusCode) => {
			const { post } = await serve(failingBody({ statusCode, message: "as given" }));
			const { res, text } = await post();
			expect(res.status).toBe(statusCode);
			expect(JSON.parse(text).error.message).toBe(statusCode < 500 ? "as given" : "Internal server error");
		});

		it("answers 500 and reports a value whose getters throw", async () => {
			const { post } = await serve(failingBody(hostile()));
			const { res, text, route } = await post();
			expect(res.status).toBe(500);
			internal(text);
			expect(route).toMatchObject({ message: NO_REASON, status: 500 });
		});

		it("ends a started stream with an error event for a value whose getters throw", async () => {
			const value = hostile();
			const { post } = await serve(
				async () =>
					new Response(new ReadableStream({ pull: (controller) => controller.error(value) }), {
						headers: { "content-type": "text/event-stream" }
					})
			);
			const { text, route } = await post({ ...hello, stream: true });
			expect(text).not.toContain("secret");
			expect(text).toContain(front === "openai" ? "[DONE]" : "event: error");
			// On the Anthropic front the stream converter words the failure itself, so the route never sees it.
			if (front === "openai") expect(route).toMatchObject({ message: NO_REASON });
		});

		it("answers 401 for an authorize hook that throws a value whose getters throw", async () => {
			const { post } = await serve(failingBody(null), { authorize: reject(hostile()) });
			const { res, text, route } = await post();
			expect(res.status).toBe(401);
			expect(JSON.parse(text).error.message).toBe("unauthorized");
			expect(route).toMatchObject({ message: NO_REASON });
		});
	});
});

describe.each([
	["null", null, NO_REASON],
	["an object with a message", { message: "disk gone" }, "disk gone"],
	["a null-prototype object", Object.create(null), NO_REASON],
	["an Error", new Error("boom"), "boom"]
])("a capture callback that throws %s", (_name, value, message) => {
	it("warns with the reason and still answers", async () => {
		const { api } = await farm(
			{ a: () => ({ body: completion("ok") }) },
			{
				capture: () => {
					throw value;
				}
			}
		);
		const seen = watch(api);
		expect((await api.send(hello)).status).toBe(200);
		expect(seen.find((event) => event.kind === "capture").message).toBe(
			`Could not capture the exchange (${message}); the reply is not affected`
		);
	});
});

it("reads the code of an Error before its message when a download fails", async () => {
	const url = "https://files.example.com/a.pdf";
	const options = { allow: ["*"], maxBytes: 100, maxRedirects: 0, timeout: 5000, allowPrivate: true, types: new Map() };
	const coded = (code) => Object.assign(new Error("boom"), { code });
	await expect(fetchUrl(url, options, { lookup: reject(coded("ENOTFOUND")) })).rejects.toMatchObject({
		kind: "dns",
		detail: "lookup of files.example.com: ENOTFOUND"
	});
	const request = () => {
		throw coded("ECONNRESET");
	};
	await expect(
		fetchUrl(url, options, { lookup: async () => [{ address: "10.0.0.10", family: 4 }], modules: { https: { request } } })
	).rejects.toMatchObject({ kind: "network", detail: "ECONNRESET" });
});

it("treats a code that cannot be read as no code in the code execution and server tool errors", async () => {
	const value = {
		message: "broke",
		get code() {
			throw new Error("no");
		}
	};
	const tool = { type: "code_execution_20250522", name: "code_execution" };
	const details = { tool, name: "code_execution" };
	const failing = codeExecution({ sandbox: { name: "fake", run: reject(value) } });
	await expect(failing.run({ code: "1" }, details)).rejects.toMatchObject({ code: "unavailable", message: "broke" });
	const producing = codeExecution({ sandbox: { name: "fake", run: async () => ({ files: [{ data: "aGk=" }] }) } });
	await expect(producing.run({ code: "1" }, { ...details, files: { put: reject(value) } })).rejects.toMatchObject({
		code: "unavailable",
		message: "broke"
	});
	const said = [];
	const search = { type: "web_search_20250305", name: "web_search" };
	const plan = { tools: new Map([["web_search", { tool: search, executor: { run: reject(value) } }]]) };
	await execute({ name: "web_search", input: {} }, plan, {
		used: new Map(),
		counts: {},
		context: {},
		announce: (spec) => said.push(spec)
	});
	expect(said[0]).toMatchObject({ kind: "unavailable", message: "web_search failed: broke" });
});

/** A streaming reply that sends `frames` and then throws `value`, or ends when there is nothing to throw. */
const streaming = (frames, failure) => () => {
	let sent = false;
	const body = new ReadableStream({
		pull(controller) {
			if (!sent) {
				sent = true;
				controller.enqueue(new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")));
			} else if (failure) controller.error(failure.value);
			else controller.close();
		}
	});
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};
const delta = { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: "Hi" } }] };

describe.each(["anthropic", "openai"])("a stream that fails after it started, on the %s front", (front) => {
	// The Anthropic front converts the stream and words the failure in its own error event, which is then what the `stream` event reads.
	const unworded = front === "anthropic" ? "Upstream stream failed" : "the upstream gave no reason";
	const fail = async (reply) => {
		const { api } = await farm({ a: reply }, { front });
		const seen = watch(api);
		const reports = [];
		const sent = await api.send({ ...hello, stream: true }, { onUsage: (report) => reports.push(report) });
		const out = [];
		let raised;
		let failed = false;
		try {
			for await (const item of sent.stream) out.push(item);
		} catch (error) {
			failed = true;
			raised = error;
		}
		await sent.usage;
		return { out, failed, raised, reports, events: seen.filter((event) => event.kind === "stream"), api };
	};

	it.each([
		["null", null, null],
		["undefined", undefined, null],
		["an empty string", "", null],
		["a string", "socket closed", "socket closed"],
		["a number", 42, "42"],
		["a plain object", { detail: "gone" }, null],
		["an object with only a code", { code: "ECONNRESET" }, "ECONNRESET"],
		["a value whose getters throw", hostile(), null],
		["an Error with an empty message", new Error(""), null],
		["an Error", new Error("boom"), "boom"]
	])("reports %s with its reason, once, with one usage report", async (_name, value, worded) => {
		const reason = worded ?? unworded;
		const { out, failed, raised, reports, events, api } = await fail(streaming([delta], { value }));
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ reason, message: `Upstream a failed after the stream started: ${reason}` });
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({ reason: "error", complete: false });
		await vi.waitFor(() => expect(api.endpoint.status().endpoints[0].inflight).toBe(0), { timeout: 5000, interval: 5 });
		// The converted stream ends with an error event; a passed-through one throws what the source threw, and nothing else.
		if (failed) expect(Object.is(raised, value)).toBe(true);
		else expect(out.at(-1)).toMatchObject({ event: "error" });
		expect(JSON.stringify(out)).not.toContain("secret");
	});

	it("keeps reading the reason of an error payload the upstream sent", async () => {
		const { events, reports } = await fail(streaming([delta, { error: { message: "engine died" } }]));
		expect(events.map((event) => event.reason)).toEqual(["engine died"]);
		expect(reports).toHaveLength(1);
	});
});
