/**
 * @fileoverview Odd but realistic requests and replies that take the fallback paths of the converters, driven through the translator's public surface.
 */
import { afterEach, describe, expect, it } from "vitest";
import { closeAll, fakeTransport, make } from "../helpers/translator.mjs";
import { patch } from "../../src/lib/estimate.mjs";

afterEach(closeAll);

const hi = [{ role: "user", content: "hi" }];

describe("requests", () => {
	it("reports a document event when a GIF may not be fetched for a Gemini upstream", async () => {
		const api = await make({
			front: "openai",
			upstreams: [{ url: "http://gemini.example.com", backend: "gemini", api: "gemini", apiKey: "key-1" }],
			settings: { documentUrls: { allow: ["files.example.com"] } },
			detect: false
		});
		const seen = [];
		api.events.on("document", (event) => seen.push(event));
		const url = "https://other.example.com/a.gif";
		await api.request({
			model: "gemini-2.5-flash",
			messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }]
		});
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ type: "document", kind: "fetch", level: "warn", model: "gemini-2.5-flash", url });
		expect(seen[0].endpoint).toEqual(expect.any(String));
	});

	it("fits the tool ids of a conversation that also has an assistant turn without tool calls", async () => {
		const api = await make({ front: "openai", upstreams: [{ url: "http://a.example.com", backend: "anthropic" }], detect: false });
		const { body, state } = await api.convert.openai.chat.to.anthropic.messages.request(
			{
				model: "m",
				messages: [
					...hi,
					{ role: "assistant", content: "one moment" },
					{ role: "user", content: "go" },
					{
						role: "assistant",
						content: null,
						tool_calls: [{ id: "call_abc", type: "function", function: { name: "f", arguments: "{}" } }]
					},
					{ role: "tool", tool_call_id: "call_abc", content: "done" }
				]
			},
			{},
			{ toolCallIds: { alphabet: "a-zA-Z0-9", min: 9, max: 9 } }
		);
		expect(body.messages[1].content).toEqual([{ type: "text", text: "one moment" }]);
		const [use] = body.messages[3].content;
		expect(use.id).toMatch(/^[a-zA-Z0-9]{9}$/);
		expect(body.messages[4].content[0].tool_use_id).toBe(use.id);
		expect(state.toolIds[use.id]).toBe("call_abc");
	});

	it("sends a Converse assistant turn that has only tool calls (content null) as its tool use", async () => {
		const api = await make({
			front: "openai",
			upstreams: [
				{
					url: "http://bedrock.example.com",
					backend: "bedrock",
					api: "converse",
					region: "us-east-1",
					accessKeyId: "AKIDEXAMPLE",
					secretAccessKey: "secret"
				}
			],
			detect: false
		});
		const { body } = await api.request({
			model: "amazon.nova-pro-v1:0",
			messages: [
				...hi,
				{ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
				{ role: "tool", tool_call_id: "c1", content: "done" }
			],
			tools: [{ type: "function", function: { name: "f", parameters: { type: "object", properties: {} } } }]
		});
		expect(body.messages[1]).toEqual({ role: "assistant", content: [{ toolUse: { toolUseId: "c1", name: "f", input: {} } }] });
	});

	it("notes an image part without a URL for Ollama's native API and names it as dropped", async () => {
		const api = await make({
			front: "openai",
			upstreams: [{ url: "http://ollama.example.com", backend: "ollama", api: "native", models: ["qwen3"] }],
			detect: false
		});
		const { body, state } = await api.request({
			model: "qwen3",
			messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url" }] }]
		});
		expect(body.messages[0].content).toBe(
			"what is this\n[An image was omitted because Ollama accepts base64 images only and the translator does not fetch URLs.]"
		);
		expect(body.messages[0].images).toBeUndefined();
		expect(state.convert.dropped).toContain("image_url");
	});

	it("keeps a deferred tool loaded when its ToolSearch result has no content", async () => {
		const api = await make({
			front: "anthropic",
			upstreams: [{ url: "http://vllm.example.com", backend: "vllm", api: "chat", models: ["qwen"] }],
			detect: false
		});
		const schema = { type: "object", properties: {} };
		const { body } = await api.request({
			model: "qwen",
			max_tokens: 16,
			tools: [
				{ name: "ToolSearch", input_schema: schema },
				{ name: "Read", input_schema: schema, defer_loading: true },
				{ name: "Write", input_schema: schema, defer_loading: true }
			],
			messages: [
				...hi,
				{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: { query: "select:Read" } }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] }
			]
		});
		const offered = body.tools.map((tool) => tool.function.name);
		expect(offered).toContain("Read");
		expect(offered).not.toContain("Write");
	});

	it("replays a computer scroll whose scroll_y is not a number as one click", async () => {
		const api = await make({ front: "openai", upstreams: [{ url: "http://a.example.com", backend: "anthropic" }], detect: false });
		const { body } = api.convert.openai.responses.to.openai.chat.request({
			model: "m",
			input: [{ type: "computer_call", id: "cu_1", call_id: "c1", action: { type: "scroll", x: 1, y: 2, scroll_y: "down" } }]
		});
		const [call] = body.messages.flatMap((message) => message.tool_calls ?? []);
		expect(JSON.parse(call.function.arguments)).toMatchObject({ action: "scroll", coordinate: [1, 2], scroll_amount: 1 });
	});
});

describe("replies", () => {
	it("turns a client tool call without arguments into an item with an empty action", async () => {
		const transport = fakeTransport(() => ({
			body: {
				id: "c",
				object: "chat.completion",
				created: 1,
				model: "qwen",
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shell" } }] },
						finish_reason: "tool_calls"
					}
				]
			}
		}));
		const api = await make({
			front: "openai",
			upstreams: [{ url: "http://vllm.example.com", backend: "vllm", api: "chat", models: ["qwen"] }],
			transport,
			detect: false
		});
		const { body, state } = api.convert.openai.responses.to.openai.chat.request({ model: "qwen", input: "x", tools: [{ type: "shell" }] });
		const reply = await api.send(body, { wire: "responses" });
		const response = api.convert.openai.chat.to.openai.responses.response(reply.body, state);
		expect(response.output).toEqual([
			expect.objectContaining({
				type: "shell_call",
				call_id: "c1",
				action: { commands: [], timeout_ms: null, max_output_length: null }
			})
		]);
	});

	it("passes on an Anthropic reply that has no content and reports no usage for it", async () => {
		const reply = { id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason: "end_turn" };
		const api = await make({
			front: "anthropic",
			upstreams: [{ url: "http://a.example.com", backend: "anthropic" }],
			transport: fakeTransport(() => ({ body: reply })),
			detect: false
		});
		const sent = await api.send({ model: "m", max_tokens: 16, messages: hi });
		expect(sent.status).toBe(200);
		expect(sent.body).toEqual(reply);
		expect(await sent.usage).toMatchObject({ reported: false, input_tokens: null, output_tokens: null });
	});

	// The converters write both counts or no usage at all, so the one-sided case is the function's own contract (`usage` may be undefined).
	it.each([
		["the completion estimate", { input_tokens: null, output_tokens: 3 }, { completion_tokens: 3, total_tokens: 3 }],
		["the prompt estimate", { input_tokens: 5, output_tokens: null }, { prompt_tokens: 5, total_tokens: 5 }]
	])("totals %s alone when the other count is absent", (_, counts, expected) => {
		expect(patch("openai", undefined, counts)).toEqual(expected);
	});
});
