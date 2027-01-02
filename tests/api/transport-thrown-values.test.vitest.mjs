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
import { NO_REASON, thrown } from "../../src/lib/errors.mjs";
import { completion } from "../helpers/fake-server.mjs";
import { closeAll, collect, fakeTransport, make } from "../helpers/translator.mjs";
import { serviceAccount } from "../helpers/google.mjs";

const dirs = [];
afterEach(async () => {
	vi.restoreAllMocks();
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
	["zero", 0, NO_REASON],
	["a plain object", { code: "gone" }, NO_REASON],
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
		await vi.waitFor(async () => expect((await api.batches.get(made.id, { front: "openai" })).status).toBe("failed"), { interval: 5 });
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
		await vi.waitFor(() => expect(seen.some((event) => event.kind === "batch")).toBe(true), { interval: 5 });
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
