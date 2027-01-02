/**
 * @fileoverview Guards and fallbacks of library functions that the translator's own surface does not reach with ordinary input.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAll, make } from "../helpers/translator.mjs";
import { capture, collect } from "../../src/lib/capture.mjs";
import { rateLimit } from "../../src/lib/guard.mjs";
import { createBudget, sign, unsign } from "../../src/lib/thinking.mjs";

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal();
	return {
		...real,
		readFile: async (path, ...rest) => {
			// A failure Node raises without a `code`: the file is too large to allocate a buffer for.
			if (path === "/example/unallocatable.pem") throw new RangeError("Array buffer allocation failed");
			return real.readFile(path, ...rest);
		}
	};
});

afterEach(closeAll);

describe("collecting drivers", () => {
	it("finds none without a driver API", () => {
		expect(collect(undefined)).toEqual([]);
	});

	it("skips a mounted folder that has no info()", () => {
		const real = { info: () => ({ order: 1 }) };
		expect(collect({ helpers: {}, real }).map((driver) => driver.name)).toEqual(["real"]);
	});
});

describe("the protocol of a request", () => {
	it("is the first candidate before a request was sent, and the sent one afterwards", async () => {
		const api = await make({ upstreams: [{ url: "http://a.example.com", backend: "openai" }], detect: false });
		const c = capture(api, { config: { front: "anthropic", settings: {} }, state: { endpoints: [], missing: new Map() } });
		const endpoint = { name: "a", driver: "openai", api: "chat" };
		expect(c.protocol(endpoint)).toBe("openai.chat");
		expect(c.protocol(endpoint, { protocol: "openai.responses" })).toBe("openai.responses");
	});
});

describe("TLS files", () => {
	it("names the failure itself when a read error has no code", async () => {
		const api = await make({ upstreams: [{ url: "http://a.example.com", backend: "openai" }], detect: false });
		await expect(api.server.start({ port: 0, tls: { key: "/example/unallocatable.pem", cert: "unused" } })).rejects.toThrow(
			"tls.key: cannot read /example/unallocatable.pem (RangeError: Array buffer allocation failed)"
		);
	});
});

describe("the rate limiter's sweep", () => {
	it("drops stale buckets and keeps the count of one that is still fresh", () => {
		let now = 0;
		const limit = rateLimit({ requests: 1, windowMs: 1000 }, () => now);
		expect(limit.take("old")).toBe(0);
		now = 600;
		expect(limit.take("fresh")).toBe(0);
		now = 1000;
		expect(limit.take("new")).toBe(0);
		expect(limit.size()).toBe(2);
		expect(limit.take("fresh")).toBe(1);
	});
});

describe("signature decoding on a shared budget", () => {
	it("rejects a decode that throws and still runs the next one", async () => {
		const budget = createBudget();
		budget.cache.has = () => {
			delete budget.cache.has;
			throw new Error("cache unavailable");
		};
		const signature = sign({ reasoning_content: "because" }, "p");
		await expect(unsign(signature, { producer: "p", budget })).rejects.toThrow("cache unavailable");
		await expect(unsign(signature, { producer: "p", budget })).resolves.toEqual({ reasoning_content: "because" });
	});
});
