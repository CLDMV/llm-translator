/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tests/server/left-early.test.vitest.mjs
 *	@Date: 2027-01-02T02:02:06-08:00 (1798884126)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2027-01-02T02:05:59-08:00 (1798884359)
 *	-----
 *	@Copyright: Copyright (c) 2013-2027 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A client that leaves while a hook still holds its request: the handler makes no upstream call for it.
 */
import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { closeAll, fakeTransport, make } from "../helpers/translator.mjs";
import { completion } from "../helpers/fake-server.mjs";

afterEach(closeAll);

const UPSTREAM = { url: "http://up.example.com", backend: "vllm", api: "chat", models: ["m"] };

describe.each([
	["/v1/messages", "anthropic", { model: "m", max_tokens: 5, messages: [{ role: "user", content: "hi" }] }],
	["/v1/chat/completions", "openai", { model: "m", messages: [{ role: "user", content: "hi" }] }]
])("a client that leaves before the handler of %s runs", (route, front, body) => {
	it("gets no upstream call, and the next request gets one", async () => {
		const transport = fakeTransport(() => ({ body: completion("ok") }));
		const api = await make({ front, upstreams: [UPSTREAM], transport, detect: false });
		const app = Fastify();
		const controller = new AbortController();
		let handled;
		const done = new Promise((resolve) => (handled = resolve));
		let first = true;
		app.addHook("preHandler", async (request, reply) => {
			if (!first) return;
			first = false;
			// Nothing here depends on time: the client leaves once the hook has its request, and the hook lets go once the connection is closed.
			const closed = new Promise((resolve) => reply.raw.once("close", resolve));
			controller.abort();
			await closed;
			// The handler runs in the turns right after this hook.
			setImmediate(() => setImmediate(handled));
		});
		await app.register(api.server.plugin);
		await app.listen({ port: 0, host: "127.0.0.1" });
		try {
			const post = (signal) =>
				fetch(`http://127.0.0.1:${app.server.address().port}${route}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
					signal
				});
			await expect(post(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
			await done;
			expect(transport.calls).toHaveLength(0);
			expect((await post()).status).toBe(200);
			expect(transport.calls).toHaveLength(1);
		} finally {
			await app.close();
		}
	});
});
