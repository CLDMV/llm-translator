/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/api/capture-snapshot.test.vitest.mjs
 *	@Date: 2027-01-01T20:58:39-08:00 (1798865919)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-01T20:58:39-08:00 (1798865919)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A capture record shows the request as it was sent, whatever the caller does with its body after calling `send`, and
 * capture changes nothing about the request or the reply.
 */
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAll, collect, fakeTransport, make } from "../helpers/translator.mjs";
import { completion, textChunks } from "../helpers/fake-server.mjs";
import * as google from "../../src/lib/google-auth.mjs";

beforeEach(() => {
	google.reset();
	// No Google credentials from the machine the test runs on.
	vi.stubEnv("GOOGLE_ACCESS_TOKEN", "");
	vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
	vi.stubEnv("CLOUDSDK_CONFIG", "/nonexistent");
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await closeAll();
});

const A = { name: "a", url: "http://a.test", backend: "vllm", api: "chat", models: ["m"] };
const B = { ...A, name: "b", url: "http://b.test" };
const CLAUDE = { name: "c", url: "http://claude.test", backend: "anthropic", models: ["m"] };

const chat = () => ({ model: "m", max_tokens: 16, messages: [{ role: "user", content: "hi" }] });

/** What a caller might do with its body once `send` has it. */
function change(body) {
	body.model = "changed";
	body.messages[0].content = "changed";
	body.messages.push({ role: "user", content: "late" });
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sse = () =>
	new Response(
		textChunks(["x", "y"])
			.map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } }
	);

/**
 * A translator with capture on, over a transport that answers by host.
 * @param {(host: string, body: any) => any} answer - Reply for a call.
 * @param {object} [config] - Extra translator config.
 * @returns {Promise<{api: any, records: any[], sent: any[]}>} Translator, its records and the bodies the upstreams got.
 */
async function boot(answer, config = {}) {
	const records = [];
	const transport = fakeTransport((url, init) => answer(new URL(url).hostname.replace(".test", ""), JSON.parse(init.body)));
	const api = await make({
		upstreams: [A],
		transport,
		detect: false,
		capture: (record) => records.push(record),
		pool: { healthInterval: 0 },
		...config
	});
	return {
		api,
		records,
		transport,
		get sent() {
			return transport.calls.map((call) => JSON.parse(call.init.body));
		}
	};
}

const written = (records, count) => vi.waitFor(() => expect(records).toHaveLength(count));

/**
 * Every record holds the caller's body as it was at the call and the upstream body as it went out.
 * @param {{records: any[], sent: any[]}} seen - What `boot` gathered.
 * @param {any} original - The body as `send` got it.
 * @returns {void}
 */
function asSent(seen, original) {
	expect(seen.records.map((record) => record.client.body)).toEqual(seen.records.map(() => original));
	expect(seen.records.map((record) => record.upstream.body)).toEqual(seen.sent);
}

describe.each(["anthropic", "openai"])("%s front", (front) => {
	it("records a reply that is not a stream as sent, with the body changed in flight", async () => {
		const seen = await boot(() => json(completion("ok")), { front });
		const body = chat();
		const original = structuredClone(body);
		const sending = seen.api.send(body);
		change(body);
		expect((await sending).status).toBe(200);
		await written(seen.records, 1);
		asSent(seen, original);
	});

	it("records a body that changes while the upstream has it as it was sent", async () => {
		const body = chat();
		const original = structuredClone(body);
		const seen = await boot(
			() => {
				change(body);
				return json(completion("ok"));
			},
			{ front }
		);
		expect((await seen.api.send(body)).status).toBe(200);
		await written(seen.records, 1);
		asSent(seen, original);
	});

	it.each(["read to the end", "closed early"])("records a stream %s as sent", async (how) => {
		const seen = await boot(() => sse(), { front });
		const body = { ...chat(), stream: true };
		const original = structuredClone(body);
		const reply = await seen.api.send(body);
		change(body);
		if (how === "closed early") {
			await reply.stream.next();
			await reply.stream.return();
		} else await collect(reply.stream);
		await written(seen.records, 1);
		asSent(seen, original);
	});

	it("records the failed attempt of a failover that cannot go on as sent", async () => {
		let finish;
		const rest = new Promise((resolve) => (finish = resolve));
		const b = { name: "b", url: "http://b.test", backend: "vertex", models: ["m"], vertex: { project: "proj", region: "us-east5" } };
		const failed = { ok: false, status: 503, headers: new Headers(), body: { cancel() {} }, text: () => rest };
		const seen = await boot(() => failed, { front, upstreams: [A, b] });
		const body = chat();
		const original = structuredClone(body);
		expect((await seen.api.send(body)).status).toBe(401);
		change(body);
		finish('{"error":{"message":"down"}}');
		await written(seen.records, 1);
		asSent(seen, original);
	});

	it("records both attempts of a failover that goes on as sent", async () => {
		const seen = await boot((host) => (host === "a" ? json({ error: { message: "down" } }, 503) : json(completion("ok"))), {
			front,
			upstreams: [A, B]
		});
		const body = chat();
		const original = structuredClone(body);
		const sending = seen.api.send(body);
		// The model stays, so the next endpoint still serves the request.
		body.messages[0].content = "changed";
		expect((await sending).status).toBe(200);
		await written(seen.records, 2);
		asSent(seen, original);
	});
});

describe("requests made of several sends", () => {
	it("records every round of a server tool run as that round was given and sent it", async () => {
		const call = {
			id: "c1",
			type: "function",
			function: { name: "web_search", arguments: '{"query":"q"}' }
		};
		const replies = [
			{
				...completion(""),
				choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }]
			},
			completion("done")
		];
		const executor = {
			type: /^web_search_/,
			schema: () => ({ type: "object", properties: { query: { type: "string" } } }),
			description: "Search.",
			run: async () => ({ content: [{ type: "web_search_result", url: "https://example.com/1", title: "one" }] })
		};
		const seen = await boot(() => json(replies.shift()), { serverTools: { executors: [executor] } });
		const body = { ...chat(), tools: [{ type: "web_search_20250305", name: "web_search" }] };
		const original = structuredClone(body);
		const sending = seen.api.send(body);
		change(body);
		expect((await sending).status).toBe(200);
		await written(seen.records, 2);
		expect(seen.records[0].client.body.messages).toEqual(original.messages);
		expect(seen.records.map((record) => record.upstream.body)).toEqual(seen.sent);
		// A later round is a request of its own, built from the caller's object when it starts: its record holds what it was given then.
		expect(seen.records[1].client.body.messages.map((message) => message.content)).toContain("late");
	});

	it("records both branches of n: 2 as sent", async () => {
		const message = {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "m",
			content: [{ type: "text", text: "ok" }],
			stop_reason: "end_turn",
			stop_sequence: null,
			usage: { input_tokens: 1, output_tokens: 1 }
		};
		const seen = await boot(() => json(message), { front: "openai", upstreams: [CLAUDE] });
		const body = { ...chat(), n: 2 };
		const original = structuredClone(body);
		const sending = seen.api.send(body);
		change(body);
		expect((await sending).status).toBe(200);
		await written(seen.records, 2);
		asSent(seen, { ...original, n: 1 });
	});

	it("records every attempt of an embeddings request as sent", async () => {
		const vector = { object: "list", data: [{ object: "embedding", index: 0, embedding: [0.1] }], model: "m" };
		const seen = await boot((host) => (host === "a" ? json({ error: { message: "down" } }, 503) : json(vector)), {
			front: "openai",
			upstreams: [A, B]
		});
		const body = { model: "m", input: ["hello"] };
		const original = structuredClone(body);
		const sending = seen.api.embeddings.send(body);
		// The model stays, so the next endpoint still serves the request.
		body.input.push("late");
		expect((await sending).status).toBe(200);
		await written(seen.records, 2);
		asSent(seen, original);
	});
});

describe("a change while the upstream has the request", () => {
	it("does not show in the record of an embeddings request", async () => {
		const body = { model: "m", input: ["hello"] };
		const original = structuredClone(body);
		const seen = await boot(
			() => {
				body.input.push("late");
				return json({ object: "list", data: [], model: "m" });
			},
			{ front: "openai" }
		);
		expect((await seen.api.embeddings.send(body)).status).toBe(200);
		await written(seen.records, 1);
		asSent(seen, original);
	});
});

/** A list that says for itself how it is written. */
class Written extends Array {
	toJSON() {
		return { written: this.length };
	}
}

/** A list that says for itself how it is read. */
class Read extends Array {
	*[Symbol.iterator]() {
		yield "read";
	}
}

/** A value that is not plain data. */
class Point {
	x = 1;
	toJSON() {
		return { point: this.x };
	}
}

/** Makes an object that answers only as itself. */
function known(shape) {
	const secrets = new WeakMap();
	const value = shape((self) => secrets.get(self).answer);
	secrets.set(value, { answer: "secret" });
	return value;
}

/** Parts of a body that only their own JSON text shows right. */
const ODD = {
	// Not in every Node the package runs on.
	...(JSON.rawJSON && { "a number kept as text": () => JSON.rawJSON("12345678901234567890") }),
	"its own toJSON": () => ({ hidden: 1, toJSON: () => ({ shown: 2 }) }),
	"a class instance with toJSON": () => new Point(),
	"a subclass of Array with its own toJSON": () => Written.from([1, 2]),
	"a subclass of Array with its own iterator": () => Read.of(1, 2),
	"a getter that knows its object by identity": () =>
		known((answer) => ({
			get value() {
				return answer(this);
			}
		})),
	"a toJSON that knows its object by identity": () =>
		known((answer) => ({
			toJSON() {
				return answer(this);
			}
		})),
	"a proxy that rewrites what is read": () =>
		new Proxy({ value: "raw" }, { get: (target, key) => (key === "value" ? "through the proxy" : Reflect.get(target, key)) }),
	"a proxied array": () => new Proxy([1, 2], {}),
	"objects of another realm": () => vm.runInNewContext('({ list: [1, { a: "b" }], when: new Date(0) })'),
	"an array with a slice of its own": () => Object.assign([1, 2], { slice: () => ["sliced"] }),
	"an array with a species of its own": () =>
		Object.assign([1, 2], {
			constructor: {
				[Symbol.species]: function () {
					return { length: 0 };
				}
			}
		}),
	"a sparse array": () => Object.assign(new Array(3), { 0: 1, 2: 3 }),
	"a __proto__ key": () => JSON.parse('{"__proto__": {"x": 1}}'),
	"no prototype": () => Object.assign(Object.create(null), { a: 1 }),
	"undefined values": () => ({ gone: undefined, list: [undefined] })
};

// The reply of a converted request carries an id of its own each time.
const answered = (reply) => ({ status: reply.status, body: { ...reply.body, id: null } });

const SENDS = [
	["send", () => completion("ok"), (api, body) => api.send(body), () => chat()],
	[
		"embeddings.send",
		() => ({ object: "list", data: [], model: "m" }),
		(api, body) => api.embeddings.send(body),
		() => ({ model: "m", input: ["hello"] })
	]
];

/**
 * The same call with capture on and with it off.
 * @param {(api: any, body: any) => Promise<any>} run - Call.
 * @param {(host: string) => any} answer - Reply for a call.
 * @param {() => any} build - Body, built anew for each side (it may be changed by the answer).
 * @param {object} [config] - Extra translator config.
 * @returns {Promise<{on: any, off: any, warnings: string[]}>} Both sides, each with its body, reply and bytes sent, and the warnings of the side with capture.
 */
async function both(run, answer, build, config = {}) {
	const warnings = [];
	const side = async (extra) => {
		const body = build();
		const seen = await boot((host) => answer(host, body), { front: "openai", ...config, ...extra });
		if (extra.capture !== false)
			seen.api.events.on("warning", (event) => {
				if (event.kind === "capture") warnings.push(event.message);
			});
		const reply = await run(seen.api, body);
		return { ...seen, body, reply, bytes: seen.transport.calls.map((call) => call.init.body) };
	};
	const on = await side({});
	const off = await side({ capture: false });
	return { on, off, warnings };
}

describe.each(SENDS)("capture changes nothing: %s", (_, reply, run, base) => {
	it.each(Object.keys(ODD))("sends and records %s", async (name) => {
		const odd = ODD[name]();
		const { on, off, warnings } = await both(
			run,
			() => json(reply()),
			() => ({ ...base(), extra: { odd } })
		);
		expect(on.reply.status).toBe(200);
		expect(on.bytes).toEqual(off.bytes);
		expect(answered(on.reply)).toEqual(answered(off.reply));
		await written(on.records, 1);
		expect(on.records[0].client.body).toEqual(JSON.parse(JSON.stringify(on.body)));
		expect(on.records[0].upstream.body).toEqual(JSON.parse(on.bytes[0]));
		expect(warnings).toEqual([]);
	});
});

/** Parts JSON cannot write. */
const UNWRITABLE = {
	"a cycle": () => {
		const part = {};
		part.self = part;
		return part;
	},
	"a BigInt": () => 1n,
	"a getter that throws": () => ({
		get value() {
			throw new Error("no value");
		}
	}),
	"a toJSON that throws something with no text": () => ({
		toJSON() {
			throw Object.create(null);
		}
	})
};

describe.each(Object.keys(UNWRITABLE))("a body with %s", (name) => {
	// The conversion of an Anthropic request to Chat Completions reads only `user_id` from `metadata`.
	const dropped = () => ({ ...chat(), metadata: { user_id: "u", extra: UNWRITABLE[name]() } });

	it("in a part the conversion drops is sent and answered as without capture, and recorded as null with one warning", async () => {
		const { on, off, warnings } = await both(
			(api, body) => api.send(body),
			() => json(completion("ok")),
			dropped,
			{
				front: "anthropic"
			}
		);
		expect(on.reply.status).toBe(200);
		expect(on.bytes).toEqual(off.bytes);
		expect(answered(on.reply)).toEqual(answered(off.reply));
		await written(on.records, 1);
		expect(on.records[0].client.body).toBeNull();
		expect(on.records[0].upstream.body).toEqual(JSON.parse(on.bytes[0]));
		expect(warnings).toEqual([expect.stringMatching(/^Could not capture the exchange \(.+\); the reply is not affected$/s)]);
	});

	it("warns once for the attempts of a failover", async () => {
		const { on, off, warnings } = await both(
			(api, body) => api.send(body),
			(host) => (host === "a" ? json({ error: { message: "down" } }, 503) : json(completion("ok"))),
			dropped,
			{ front: "anthropic", upstreams: [A, B] }
		);
		expect(on.bytes).toEqual(off.bytes);
		await written(on.records, 2);
		expect(on.records.map((record) => record.client.body)).toEqual([null, null]);
		expect(warnings).toEqual([expect.stringMatching(/^Could not capture the exchange/)]);
	});

	it.each(SENDS)("that fails the request fails %s the same way", async (_, reply, run, base) => {
		const part = UNWRITABLE[name]();
		const { on, off, warnings } = await both(
			run,
			() => json(reply()),
			() => ({ ...base(), extra: part })
		);
		expect(on.reply.status).toBeGreaterThanOrEqual(400);
		expect(on.bytes).toEqual(off.bytes);
		expect(answered(on.reply)).toEqual(answered(off.reply));
		await written(on.records, 1);
		expect(on.records[0].client.body).toBeNull();
		expect(on.records[0].upstream.body).toBeNull();
		expect(warnings).toEqual([expect.stringMatching(/^Could not capture the exchange/)]);
	});

	it.each(SENDS)("that fails every attempt of a pool is reported once: %s", async (_, reply, run, base) => {
		const part = UNWRITABLE[name]();
		const { on, warnings } = await both(
			run,
			() => json(reply()),
			() => ({ ...base(), extra: part }),
			{ upstreams: [A, B] }
		);
		await written(on.records, 2);
		expect(on.records.map((record) => record.upstream.body)).toEqual([null, null]);
		expect(warnings).toEqual([expect.stringMatching(/^Could not capture the exchange/)]);
	});
});

describe("a body the conversion makes unwritable", () => {
	it("is reported though the client's own body could be recorded", async () => {
		let reads = 0;
		const once = {
			toJSON() {
				if (reads++ > 0) throw new Error("read twice");
				return "first";
			}
		};
		const { on, warnings } = await both(
			(api, body) => api.send(body),
			() => json(completion("ok")),
			() => ((reads = 0), { ...chat(), user: once })
		);
		await written(on.records, 1);
		expect(on.records[0].client.body.user).toBe("first");
		expect(on.records[0].upstream.body).toBeNull();
		expect(warnings).toEqual([expect.stringContaining("read twice")]);
	});
});

describe("capture off", () => {
	it("never reads a part the request does not use", async () => {
		let reads = 0;
		const seen = await boot(() => json(completion("ok")), { capture: false });
		const metadata = {
			get extra() {
				return ++reads;
			}
		};
		expect((await seen.api.send({ ...chat(), metadata })).status).toBe(200);
		expect(reads).toBe(0);
	});
});

describe("what the caller and the callback do between attempts", () => {
	it.each(SENDS)("a body changed before a failover is sent the same with capture on as off: %s", async (_, reply, run, base) => {
		const { on, off } = await both(
			run,
			(host, body) => {
				if (host !== "a") return json(reply());
				body.model = "m";
				body.user = "changed";
				return json({ error: { message: "down" } }, 503);
			},
			base,
			{ upstreams: [A, B] }
		);
		expect(on.bytes).toHaveLength(2);
		expect(on.bytes).toEqual(off.bytes);
		expect(answered(on.reply)).toEqual(answered(off.reply));
		await written(on.records, 2);
		expect(on.records.map((record) => record.upstream.body)).toEqual(on.bytes.map((text) => JSON.parse(text)));
	});

	it.each([
		["over the next protocol", { ...A, api: "auto" }, () => json({ detail: "Not Found" }, 404), {}, { wire: "responses" }],
		[
			"without images",
			A,
			() => json({ error: { message: "m is not a multimodal model" } }, 400),
			{ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] },
			{}
		]
	])("a body changed while the retry %s is out is recorded as it was sent", async (_, upstream, refuse, extra, options) => {
		const parameters = { type: "object", properties: {} };
		const body = { ...chat(), ...extra, tools: [{ type: "function", function: { name: "t", parameters } }] };
		let calls = 0;
		const seen = await boot(
			() => {
				if (calls++ === 0) return refuse();
				parameters.properties.later = { type: "string" };
				return json(completion("ok"));
			},
			{ front: "openai", upstreams: [upstream] }
		);
		expect((await seen.api.send(body, options)).status).toBe(200);
		await written(seen.records, 1);
		expect(seen.sent).toHaveLength(2);
		expect(seen.records[0].upstream.body).toEqual(seen.sent[1]);
	});

	it.each(SENDS)("a record changed by the callback changes no request and no other record: %s", async (_, reply, run, base) => {
		const records = [];
		const seen = await boot((host) => (host === "a" ? json({ error: { message: "down" } }, 503) : json(reply())), {
			front: "openai",
			upstreams: [A, B],
			capture: (record) => {
				records.push(structuredClone(record));
				for (const body of [record.client.body, record.upstream.body]) {
					body.model = "changed";
					body.extra = "changed";
				}
			}
		});
		const body = base();
		const original = structuredClone(body);
		expect((await run(seen.api, body)).status).toBe(200);
		await written(records, 2);
		expect(body).toEqual(original);
		expect(records[1].client.body).toEqual(original);
		expect(seen.sent[1]).toEqual(seen.sent[0]);
		expect(records[1].upstream.body).toEqual(seen.sent[1]);
	});
});
