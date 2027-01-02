/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/api/failover-open-body.test.vitest.mjs
 *	@Date: 2027-01-01T18:35:34-08:00 (1798857334)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-01T18:35:34-08:00 (1798857334)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A failover that cannot go on, because the request for the next endpoint cannot be built, still records the failed attempt and
 * cancels its response body, and the caller gets the same error as before, without waiting for either.
 */
import { once } from "node:events";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAll, collect, make } from "../helpers/translator.mjs";
import { completion, textChunks } from "../helpers/fake-server.mjs";
import * as google from "../../src/lib/google-auth.mjs";

beforeEach(() => {
	google.reset();
	// No Google credentials from the machine the test runs on.
	vi.stubEnv("GOOGLE_ACCESS_TOKEN", "");
	vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
	vi.stubEnv("CLOUDSDK_CONFIG", "/nonexistent");
});
const servers = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	await closeAll();
	while (servers.length > 0) {
		const server = servers.pop();
		server.closeAllConnections();
		server.close();
	}
});

const hello = { model: "m", max_tokens: 16, messages: [{ role: "user", content: "hi" }] };
const strictTool = {
	name: "t",
	strict: true,
	input_schema: { type: "object", properties: { n: { type: "integer", minimum: 1 } }, required: ["n"] }
};
const FAILURE = { error: { message: "a broke", type: "BadRequestError", code: 503 } };

const A = { name: "a", url: "http://a.test", backend: "vllm", models: ["m"] };
/** The two ways the request for the second endpoint cannot be built. */
const NEXT = {
	"no Google credentials": {
		upstream: { name: "b", url: "http://b.test", backend: "vertex", models: ["m"], vertex: { project: "proj", region: "us-east5" } },
		body: hello,
		status: 401
	},
	"a strict tool": {
		upstream: { name: "b", url: "http://b.test", backend: "vllm", models: ["m"], settings: { unknownFields: "error" } },
		body: { ...hello, tools: [strictTool] },
		status: 400
	}
};

/**
 * A 503 reply that counts how often its body is read and cancelled.
 * @param {object} [options] - `{ text, cancel }`: what reading the body and what cancelling it do.
 * @returns {{response: any, reads: number, cancels: number}} The reply and its counts.
 */
function failed({ text = async () => JSON.stringify(FAILURE), cancel } = {}) {
	const seen = { reads: 0, cancels: 0, response: null };
	seen.response = {
		ok: false,
		status: 503,
		headers: new Headers({ "content-type": "application/json" }),
		body: {
			cancel() {
				seen.cancels++;
				return cancel?.();
			}
		},
		text() {
			seen.reads++;
			return text();
		}
	};
	return seen;
}

const down = () => {
	throw new TypeError("fetch failed");
};

/**
 * A translator over the endpoints.
 * @param {any[]} upstreams - Endpoints.
 * @param {Function} transport - Transport.
 * @param {any} [capture] - The `capture` option.
 * @returns {Promise<any>} Translator.
 */
const translator = (upstreams, transport, capture = false) =>
	make({ upstreams, transport, capture, detect: false, pool: { healthInterval: 0 } });

/**
 * A capture callback that keeps its records.
 * @param {(record: any) => any} [keep] - What to keep of a record.
 * @returns {{records: any[], callback: Function, recorded: Promise<void>}} `recorded` resolves with the first record.
 */
function sink(keep = (record) => record) {
	const records = [];
	let first;
	const recorded = new Promise((resolve) => (first = resolve));
	const callback = (record) => {
		records.push(keep(record));
		first();
	};
	return { records, callback, recorded };
}

const cancelled = (seen) => vi.waitFor(() => expect(seen.cancels).toBe(1));

const inflight = (api) => api.endpoint.status().endpoints.map((entry) => entry.inflight);

/**
 * What the caller gets when the second endpoint is the only one, so its request is the first that cannot be built.
 * @param {any} next - Entry of `NEXT`.
 * @param {any} body - Client body.
 * @returns {Promise<any>} Status and body of the reply.
 */
async function alone(next, body) {
	const api = await translator([next.upstream], down);
	const { status, body: error } = await api.send(body);
	return { status, error };
}

describe.each(Object.keys(NEXT))("the next endpoint cannot be built for: %s", (why) => {
	const next = NEXT[why];

	describe.each([false, true])("stream: %s", (stream) => {
		const body = { ...next.body, stream };

		it.each([false, true])("after a 503, capture %s: one cancel, the same error, no slot held", async (capture) => {
			const first = failed();
			const { records, callback, recorded } = sink((record) => ({ ...record, cancels: first.cancels }));
			const api = await translator([A, next.upstream], async () => first.response, capture && callback);
			const reply = await api.send(body);
			expect({ status: reply.status, error: reply.body }).toEqual(await alone(next, body));
			expect(reply.status).toBe(next.status);
			expect(await reply.usage).toMatchObject({ upstream: "a", reason: "error" });
			await cancelled(first);
			if (capture) await recorded;
			expect(first.reads).toBe(capture ? 1 : 0);
			expect(inflight(api)).toEqual([0, 0]);
			expect(records).toHaveLength(capture ? 1 : 0);
			if (capture) {
				// The record is made before the body is cancelled, and says nothing of a move to another endpoint.
				expect(records[0]).toMatchObject({ endpoint: "a", attempt: 1, cancels: 0, response: { status: 503, body: FAILURE } });
				expect(records[0]).not.toHaveProperty("failover");
			}
		});

		it.each([false, true])("after an unreachable endpoint, capture %s: the same error, no slot held", async (capture) => {
			const { records, callback, recorded } = sink();
			const api = await translator([A, next.upstream], down, capture && callback);
			const reply = await api.send(body);
			expect({ status: reply.status, error: reply.body }).toEqual(await alone(next, body));
			expect(inflight(api)).toEqual([0, 0]);
			if (capture) await recorded;
			expect(records).toHaveLength(capture ? 1 : 0);
			if (capture) {
				expect(records[0]).toMatchObject({ endpoint: "a", response: { error: "Could not reach the upstream (a): fetch failed" } });
				expect(records[0]).not.toHaveProperty("failover");
			}
		});
	});
});

describe("a cancel or a capture that fails", () => {
	const next = NEXT["no Google credentials"];

	it.each([
		["rejects", () => Promise.reject(new Error("locked"))],
		["never settles", () => new Promise(() => {})]
	])("a cancel that %s neither replaces nor delays the error", async (_, cancel) => {
		const first = failed({ cancel });
		const api = await translator([A, next.upstream], async () => first.response);
		const reply = await api.send(hello);
		expect({ status: reply.status, error: reply.body }).toEqual(await alone(next, hello));
		await cancelled(first);
		expect(inflight(api)).toEqual([0, 0]);
	});

	it.each([
		[
			"throws",
			() => {
				throw new Error("sink");
			}
		],
		["rejects", () => Promise.reject(new Error("sink"))],
		["never settles", () => new Promise(() => {})]
	])("a capture callback that %s neither replaces nor delays the error", async (_, sink) => {
		const first = failed();
		const api = await translator([A, next.upstream], async () => first.response, sink);
		const reply = await api.send(hello);
		expect({ status: reply.status, error: reply.body }).toEqual(await alone(next, hello));
		await cancelled(first);
		expect(inflight(api)).toEqual([0, 0]);
	});

	it("a body that cannot be read is recorded as null and still cancelled", async () => {
		const first = failed({ text: () => Promise.reject(new Error("cut off")) });
		const { records, callback, recorded } = sink();
		const api = await translator([A, next.upstream], async () => first.response, callback);
		const reply = await api.send(hello);
		expect(reply.status).toBe(401);
		await recorded;
		expect(records[0].response).toMatchObject({ status: 503, body: null });
		await cancelled(first);
	});

	it("cancels the stream of a real response that is still open", async () => {
		let cancels = 0;
		const open = new ReadableStream({
			cancel() {
				cancels++;
			}
		});
		const api = await translator([A, next.upstream], async () => new Response(open, { status: 503 }));
		expect((await api.send(hello)).status).toBe(401);
		await vi.waitFor(() => expect(cancels).toBe(1));
	});
});

describe("a failed body that is still arriving", () => {
	const next = NEXT["no Google credentials"];

	describe.each(["anthropic", "openai"])("%s front", (front) => {
		it.each([false, true])("never ends, stream %s: the error comes at once and the slot is free", async (stream) => {
			const first = failed({ text: () => new Promise(() => {}) });
			const { records, callback } = sink();
			const api = await make({
				front,
				upstreams: [A, next.upstream],
				transport: async () => first.response,
				capture: callback,
				detect: false,
				pool: { healthInterval: 0 }
			});
			const reply = await api.send({ ...hello, stream });
			expect(reply.status).toBe(401);
			expect(await reply.usage).toMatchObject({ upstream: "a", reason: "error" });
			expect(inflight(api)).toEqual([0, 0]);
			expect([first.reads, first.cancels, records.length]).toEqual([1, 0, 0]);
		});
	});

	it("ends later: the error comes first, then the whole record, then one cancel", async () => {
		let finish;
		const rest = new Promise((resolve) => (finish = resolve));
		const first = failed({ text: () => rest });
		const { records, callback, recorded } = sink((record) => ({ ...record, cancels: first.cancels }));
		const api = await translator([A, next.upstream], async () => first.response, callback);
		expect((await api.send(hello)).status).toBe(401);
		expect([first.cancels, records.length]).toEqual([0, 0]);
		finish(JSON.stringify(FAILURE));
		await recorded;
		expect(records).toMatchObject([{ endpoint: "a", attempt: 1, cancels: 0, response: { status: 503, body: FAILURE } }]);
		await cancelled(first);
	});

	it.each([false, true])("is closed by the caller's abort, stream %s: one record with a null body", async (stream) => {
		let closed;
		const server = http.createServer((req, res) => {
			closed = once(res, "close");
			res.writeHead(503, { "content-type": "application/json" });
			res.write('{"error":');
		});
		servers.push(server);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const { records, callback, recorded } = sink();
		const url = `http://127.0.0.1:${server.address().port}`;
		const api = await make({
			upstreams: [{ ...A, url }, next.upstream],
			capture: callback,
			detect: false,
			pool: { healthInterval: 0 }
		});
		const controller = new AbortController();
		const reply = await api.send({ ...hello, stream }, { signal: controller.signal });
		expect(reply.status).toBe(401);
		expect(inflight(api)).toEqual([0, 0]);
		expect(records).toHaveLength(0);
		controller.abort();
		await recorded;
		await closed;
		expect(records).toMatchObject([{ endpoint: "a", response: { status: 503, body: null } }]);
	});
});

describe("an error that is not the translator's", () => {
	it.each([false, true])("is thrown as it is, capture %s, and the failed body is cancelled", async (capture) => {
		const boom = new Error("boom");
		const first = failed();
		let answered = false;
		const body = {
			model: "m",
			max_tokens: 16,
			get messages() {
				if (answered) throw boom;
				return hello.messages;
			}
		};
		const api = await translator(
			[A, { ...A, name: "b", url: "http://b.test" }],
			async () => ((answered = true), first.response),
			capture && (() => {})
		);
		await expect(api.send(body)).rejects.toBe(boom);
		await cancelled(first);
		expect(inflight(api)).toEqual([0, 0]);
	});
});

describe("a failover that goes on", () => {
	it.each([false, true])("is unchanged, stream %s: one record with the reason, one cancel", async (stream) => {
		const first = failed();
		const records = [];
		const frames = textChunks(["x"])
			.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`)
			.join("");
		const api = await translator(
			[A, { ...A, name: "b", url: "http://b.test" }],
			async (url) => {
				if (url.startsWith("http://a.test")) return first.response;
				return stream
					? new Response(frames, { headers: { "content-type": "text/event-stream" } })
					: new Response(JSON.stringify(completion("b")), { headers: { "content-type": "application/json" } });
			},
			(record) => records.push(record)
		);
		const reply = await api.send({ ...hello, stream });
		expect(reply.status).toBe(200);
		if (stream) await collect(reply.stream);
		expect((await reply.usage).upstream).toBe("b");
		expect(first.cancels).toBe(1);
		expect(records.map((record) => [record.endpoint, record.failover])).toEqual([
			["a", "HTTP 503"],
			["b", undefined]
		]);
		await vi.waitFor(() => expect(inflight(api)).toEqual([0, 0]));
	});
});

describe("a retry on the same endpoint that cannot be built", () => {
	// These retries read the refusal before they prepare the next request, so no response is left open when that fails.
	it.each([
		["the next protocol", { front: "openai", status: 404, upstream: A, extra: {}, options: { wire: "responses" } }],
		[
			"the JSON instruction",
			{
				front: "openai",
				status: 400,
				upstream: { name: "a", url: "http://a.test", backend: "anthropic", models: ["m"] },
				extra: { response_format: { type: "json_object" } }
			}
		]
	])("has already read the response: %s", async (_, { front, status, upstream, extra, options }) => {
		const boom = new Error("boom");
		let refusal;
		const body = {
			model: "m",
			max_tokens: 16,
			...extra,
			get messages() {
				if (refusal) throw boom;
				return hello.messages;
			}
		};
		const api = await make({
			front,
			upstreams: [upstream],
			detect: false,
			transport: async () => (refusal = new Response('{"detail":"Not Found"}', { status }))
		});
		await expect(api.send(body, options)).rejects.toBe(boom);
		expect(refusal.bodyUsed).toBe(true);
		expect(inflight(api)).toEqual([0]);
	});
});
