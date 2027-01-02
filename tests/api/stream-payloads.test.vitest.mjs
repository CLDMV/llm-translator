/**
 * @fileoverview Events of a pass-through stream whose data has no model name to restore.
 */
import { afterEach, describe, expect, it } from "vitest";
import { closeAll, collect, make } from "../helpers/translator.mjs";

afterEach(closeAll);

describe("restoring the model name of a pass-through stream", () => {
	it("passes data that is not an object through unchanged, and still restores the name in the chunks around it", async () => {
		const api = await make({
			front: "openai",
			upstreams: [{ url: "http://a.test", backend: "openai", api: "chat" }],
			aliases: { nick: "real" },
			detect: false
		});
		const { body, state } = await api.request({ model: "nick", stream: true, messages: [{ role: "user", content: "hi" }] });
		expect(body.model).toBe("real");
		const chunk = (content) => ({ model: "real", choices: [{ index: 0, delta: { content } }] });
		const wire = [chunk("a"), "keep-alive", 7, null, chunk("b")].map((data) => `data: ${JSON.stringify(data)}\n\n`).join("");
		const events = await collect(api.stream(`${wire}data: [DONE]\n\n`, state));
		expect(events.map((event) => event.data)).toEqual([
			{ ...chunk("a"), model: "nick" },
			"keep-alive",
			7,
			null,
			{ ...chunk("b"), model: "nick" },
			"[DONE]"
		]);
	});
});
