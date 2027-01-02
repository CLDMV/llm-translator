/**
 * @fileoverview Odd inputs of the hosted-tool and MCP runner: markers a caller built by hand, replay-only streams, failing and colliding MCP
 * servers. Upstreams are fakes, and the MCP server is in process or a stub `fetch`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { closeAll, collect, fakeTransport, make } from "../helpers/translator.mjs";
import { openaiSse } from "../helpers/streams.mjs";
import { mockMcp } from "../helpers/mock-mcp.mjs";

const servers = [];
afterEach(async () => {
	await closeAll();
	while (servers.length > 0) await servers.pop().close();
});

const chat = { url: "http://vllm.example.com", backend: "vllm", api: "chat", models: ["qwen"] };
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const completion = (message, finish) => ({
	id: "c",
	object: "chat.completion",
	created: 1,
	model: "qwen",
	choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }],
	usage
});
const saying = (content) => ({ body: completion({ content }, "stop") });
const calling = (name) => ({
	body: completion({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: "{}" } }] }, "tool_calls")
});
const toChat = (api) => api.convert.openai.responses.to.openai.chat;
const fromChat = (api) => api.convert.openai.chat.to.openai.responses;

/** A translator whose upstream answers with the scripted replies. */
async function start(replies, serverTools) {
	let turn = 0;
	const transport = fakeTransport(() => replies[turn++]);
	const api = await make({ front: "openai", upstreams: [chat], transport, detect: false, ...(serverTools ? { serverTools } : {}) });
	return { api, transport, sent: () => transport.calls.map((call) => JSON.parse(call.init.body)) };
}

/** Convert a Responses request, send it and convert the reply back. */
async function respond(api, body) {
	const { body: made, state } = toChat(api).request(body);
	const reply = await api.send(made, { wire: "responses" });
	return fromChat(api).response(reply.body, state);
}

describe("a hosted tool marker built by hand", () => {
	it("names the kind when the marker carries no tool to name", async () => {
		const { api, transport } = await start([]);
		const reply = await api.send(
			{ model: "qwen", messages: [{ role: "user", content: "x" }], tools: [{ llmt_hosted: { kind: "web_search", at: "tools[0]" } }] },
			{ wire: "responses" }
		);
		expect(reply.status).toBe(400);
		expect(reply.body.error).toMatchObject({ code: "unsupported_tool", param: "tools[0]" });
		expect(reply.body.error.message).toContain("tools[0]: the web_search tool needs an executor for web_search");
		expect(transport.calls).toHaveLength(0);
	});
});

describe("a stream that only replays hosted history", () => {
	it("settles the usage report with the upstream's counts when the stream has been read", async () => {
		const base = { id: "s", object: "chat.completion.chunk", created: 1, model: "qwen" };
		const wire = openaiSse([
			{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "fine" }, finish_reason: null }] },
			{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
			{ ...base, choices: [], usage },
			"[DONE]"
		]);
		const { api } = await start([{ body: wire, headers: { "content-type": "text/event-stream" } }]);
		const { body } = toChat(api).request({
			model: "qwen",
			stream: true,
			input: [
				{ role: "user", content: "q" },
				{ type: "web_search_call", id: "ws_1", status: "failed", action: { type: "search", query: "x" } },
				{ role: "user", content: "more" }
			]
		});
		const reports = [];
		const reply = await api.send(body, { wire: "responses", onUsage: (report) => reports.push(report) });
		const chunks = await collect(reply.stream);
		expect(chunks.at(-1).data).toBe("[DONE]");
		const report = await reply.usage;
		expect(report).toMatchObject({ complete: true, reason: "done", input_tokens: 10, output_tokens: 5 });
		expect(reports).toEqual([report]);
	});
});

describe("the mcp tool", () => {
	const mcpTool = (server_url) => ({ type: "mcp", server_label: "docs", server_url, require_approval: "never" });

	it("lists a server as failed with the text of a thrown value that is not an Error", async () => {
		const mcp = {
			hosts: ["mcp.example.com"],
			lookup: async () => [{ address: "203.0.113.5" }],
			fetch: async () => {
				throw "connection lost";
			}
		};
		const { api } = await start([saying("ok")], { executors: [], mcp });
		const response = await respond(api, { model: "qwen", input: "q", tools: [mcpTool("https://mcp.example.com/")] });
		expect(response.output[0]).toMatchObject({ type: "mcp_list_tools", tools: [], error: "connection lost" });
	});

	it("offers only the first of two tools whose function names collide, and calls that one", async () => {
		const server = await mockMcp({
			tools: [
				{ name: "a.b", description: "first" },
				{ name: "a_b", description: "second" }
			]
		});
		servers.push(server);
		const { api, sent } = await start([calling("mcp_docs_a_b"), saying("ok")], { executors: [], mcp: { hosts: ["127.0.0.1"] } });
		await respond(api, { model: "qwen", input: "q", tools: [mcpTool(server.url)] });
		expect(sent()[0].tools.map((tool) => [tool.function.name, tool.function.description])).toEqual([["mcp_docs_a_b", "first"]]);
		const calls = server.requests.filter((request) => request.body?.method === "tools/call");
		expect(calls.map((request) => request.body.params.name)).toEqual(["a.b"]);
	});

	it("gives a listed tool without an input schema an empty object schema", async () => {
		const { api, sent } = await start([saying("ok")], { executors: [], mcp: { hosts: ["mcp.example.com"] } });
		await respond(api, {
			model: "qwen",
			tools: [mcpTool("https://mcp.example.com/")],
			input: [
				{ type: "mcp_list_tools", id: "mcpl_1", server_label: "docs", tools: [{ name: "search" }] },
				{ role: "user", content: "q" }
			]
		});
		expect(sent()[0].tools[0].function).toMatchObject({ name: "mcp_docs_search", parameters: { type: "object", properties: {} } });
	});
});
