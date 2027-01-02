/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: src/api/send.mjs
 *	@Date: 2026-10-25T12:29:36-07:00 (1792956576)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-29T22:52:53-08:00 (1796021573)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Root api: full round trip to the upstream through the configured transport.
 * @module @cldmv/llm-translator/send
 */
import { context, self } from "../lib/runtime.mjs";
import { NO_REASON, TranslatorError, thrown } from "../lib/errors.mjs";
import * as http from "../lib/http.mjs";
import * as images from "../lib/images.mjs";
import * as tools from "../lib/tools.mjs";
import { parse as parseError } from "../lib/upstream-error.mjs";
import { meter as createMeter, normalize } from "../lib/usage.mjs";
import { capture } from "../lib/capture.mjs";
import { estimate, bodyLength, output, patch, stream as estimating } from "../lib/estimate.mjs";
import { warn } from "../lib/warn.mjs";
import { start as record, take } from "../lib/record.mjs";
import { emit } from "../lib/events.mjs";
import { MISSING } from "../lib/responses-upstream.mjs";
import { MESSAGES, RESPONSES, CONVERSE, remember } from "../lib/protocol.mjs";
import * as pool from "../lib/pool.mjs";
import { createBudget } from "../lib/thinking.mjs";
import * as fanout from "../lib/fanout.mjs";
import * as servertools from "../lib/servertools.mjs";
import * as hostedtools from "../lib/hostedtools.mjs";
import * as compaction from "../lib/compaction.mjs";
import { refresh } from "../lib/health.mjs";
import { closing, drop } from "../lib/source.mjs";

const SSE_HEADERS = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-accel-buffering": "no" };

/**
 * Send a client request to the routed upstream and return the client-protocol reply.
 *
 * Every reply, including error replies, carries a non-enumerable `usage` property: a `Promise` of the usage report that never rejects.
 * For JSON and error replies it is already settled. For a stream reply it settles when the stream ends, throws or is returned early
 * (`break` or `return()`); a stream nobody iterates never settles. Closing a stream early, also before its first read, cancels the
 * upstream's response body. While a read is pending on a silent upstream, `return()` waits for that read; aborting the `signal` stops it at
 * once. `onUsage` is called with the same report exactly once, also when `send` throws (for example when the caller aborted). The report is `{ input_tokens, output_tokens, cache_read_input_tokens,
 * cache_creation_input_tokens, reported, complete, reason, model, requested, upstream, front, stream }`: token fields are numbers or
 * `null` (never 0 for unknown), `reported` is false when the upstream carried no usage, `complete` is true only for a reply that finished
 * normally and `reason` is `"done"`, `"aborted"`, `"error"` or `"upstream_error"`. A stream that ends early reports the usage seen so far. A stream the consumer returns
 * early is `"done"` when its end marker had been read and nothing failed, `"error"` when a failure had been read, and `"aborted"` otherwise.
 *
 * When a converted reply's upstream did not report a side of the usage (input or output; all zero counts as not reported), the
 * client-protocol reply carries an estimate for that side instead of zero: the server tokenizer's count when the driver has one (not
 * for an OpenAI-front stream whose usage the client will not see), else one token per four characters (what `token.count` uses) for the
 * input, and one token per four characters of generated text for the output. Real sides are left alone. The report never presents
 * estimates as real counts: its token fields keep only what the upstream reported and the estimates are in
 * `estimated: { input_tokens, output_tokens }` (null for a side that was reported, and null altogether when nothing was estimated).
 * On the Anthropic front a stream carries them in the final `message_delta`, because `message_start` is sent before the output is known.
 * Replies passed through without conversion are never altered.
 *
 * An OpenAI-front request with `n` above 1 whose upstream speaks the Anthropic protocol (which has no `n`) is answered by `n` parallel
 * single-choice requests, one `send` each (so pools, failover, capture and events apply per branch). The choices come back numbered 0 to
 * n-1 and the usage is the sum of the branches; `onUsage` is called once with the summed report (`reason` and `complete` follow the
 * branch that failed first). The first branch to fail ends the request: the others are aborted and the failure is the reply, or, once
 * a stream has started, an error chunk and `[DONE]`. Aborting the caller's signal aborts every branch. An OpenAI-protocol upstream
 * receives `n` unchanged and answers it itself.
 *
 * An Anthropic-front request whose server tools (`web_search_*`, `web_fetch_*`, `code_execution_*`, `tool_search_*`) have an executor
 * (the `serverTools` config or call option, see `lib/servertools`) and whose upstream is converted is answered by the server tool runner:
 * the tools are offered as function tools, the executor runs when the model calls one, and the upstream is asked again until the model
 * stops calling them. The reply carries `server_tool_use` and result blocks, `usage.server_tool_use` counters and the usage summed over the
 * rounds (`onUsage` is called once with the combined report); a turn cut off by the round cap ends with `stop_reason: "pause_turn"`. A
 * request passed through to an Anthropic upstream, or with no executor, is not affected.
 * @param {any} body - Client request body (per `front`).
 * @param {any} [options] - `{ signal, front, wire, headers, clientHeaders, filter, cacheSalt, onUsage, log, serverTools }`: abort signal for the upstream call, per-call front, `wire: "responses"` for the Chat Completions form of a Responses API request, extra upstream headers, client headers forwarded to a native Anthropic upstream, the pass-through body filter (see `request`) and the usage callback (an exception in it is reported as a `usage` event and never breaks the reply), the logger this request's events also go to (used by the server) and `serverTools` (`[executors]` or `{ executors, maxRounds }`, tried before the config's).
 * @returns {Promise<{status: number, headers: Record<string,string>, body: any, usage: Promise<any>} | {status: number, headers: Record<string,string>, stream: AsyncIterable<{event?: string, data: *}>, usage: Promise<any>}>} A JSON reply, or a stream reply when the client asked for streaming and the upstream accepted.
 */
export async function send(body, options = {}) {
	const { transport, textOnly, jsonInstruction } = context.state;
	const { request, response, stream, error } = self;
	const build = error.build;
	const { config, state } = context;
	const captured = capture(self, context, options.front);
	const object = body && typeof body === "object" && !Array.isArray(body);
	const meta = {
		model: null,
		requested: object && typeof body.model === "string" ? body.model : null,
		upstream: null,
		front: options.front ?? config.front,
		stream: object && body.stream === true
	};
	const meter = createMeter(meta, options.onUsage, (message, details) =>
		warn(config, state, message, { type: "usage", ...details, log: options.log })
	);
	const attach = (reply) => Object.defineProperty(reply, "usage", { value: meter.usage, enumerable: false, configurable: true });
	let nested = false;
	try {
		// `n` above 1 for an Anthropic-protocol upstream (which has no `n`) becomes `n` parallel single-choice requests, each a `send` of its own.
		const warning = (message, details) => warn(config, state, message, { type: "usage", ...details, log: options.log });
		// Automatic compaction (`context_management` on a Responses request): the conversation is summarised first when it is long, then the turn runs.
		if (compaction.wants(captured, body, options)) {
			nested = true;
			return await compaction.run({
				body,
				options,
				send,
				warn: warning,
				count: (counted) => self.token.count(counted, { signal: options.signal, front: options.front }),
				fail: (status, message, details) => build(status, message, { ...details, front: options.front })
			});
		}
		const count = fanout.wants(captured, body);
		if (count > 0) {
			nested = true;
			return await fanout.run({ body, count, options, send, warn: warning });
		}
		// Server tools with an executor, on a converted upstream, are run by the translator: each upstream round is a `send` of its own.
		const plan = servertools.wants(captured, body, options);
		if (plan !== null) {
			nested = true;
			return await servertools.run({ body, plan, options, send, warn: warning, c: captured });
		}
		// The Responses front's hosted tools (`web_search`, `code_interpreter`, `tool_search`) are run the same way; a hosted tool without an executor is refused here.
		const hosted = hostedtools.wants(captured, body, options);
		if (hosted !== null) {
			nested = true;
			return await hostedtools.run({ body, plan: hosted, options, send, warn: warning, c: captured });
		}
		return attach(await round({ transport, textOnly, jsonInstruction, request, response, stream, error, captured }, body, options, meter));
	} catch (cause) {
		// The branches (or rounds) reported their usage (once, summed) and their events themselves.
		if (nested) throw cause;
		if (!(cause instanceof TranslatorError)) {
			if (!options.signal?.aborted) {
				emit(captured, { type: "error", kind: "exception", level: "error", message: thrown(cause, NO_REASON).message, log: options.log });
			}
			meter.finish(options.signal?.aborted ? "aborted" : "error");
			throw cause;
		}
		meter.finish("error");
		return attach(build(cause.status, cause.message, { type: cause.type, code: cause.code, param: cause.param, front: options.front }));
	}
}

/**
 * The round trip itself; throws `TranslatorError` for conversion and connection failures.
 * @param {any} api - Captured `{ transport, textOnly, jsonInstruction, request, response, stream, error, captured }` (`captured` is the `lib/capture` result).
 * @param {any} body - Client request body.
 * @param {any} options - `{ signal, front, headers, clientHeaders, filter }`.
 * @param {any} meter - Usage meter (see `lib/usage`); settled here for every outcome except a live stream.
 * @returns {Promise<any>} Client-protocol reply.
 */
async function round({ transport, textOnly, jsonInstruction, request, response, stream, error, captured }, body, options, meter) {
	// The client body as it is at the call, for the capture records of every attempt: taken before anything is awaited.
	const taken = take(captured.config, body);
	const ask = {
		front: options.front,
		wire: options.wire,
		headers: options.headers,
		clientHeaders: options.clientHeaders,
		filter: options.filter,
		cacheSalt: options.cacheSalt,
		signal: options.signal,
		usage: true,
		budget: createBudget(),
		log: options.log
	};
	/**
	 * Emit an event of this request.
	 * @param {any} spec - Event spec (see `lib/events`).
	 * @returns {void}
	 */
	const announce = (spec) => {
		emit(captured, { ...spec, log: options.log });
	};
	// An OpenAI-front client sees the final usage chunk only when it asked for one; the meter always gets it.
	const hide = meter.meta.front === "openai" && body?.stream_options?.include_usage !== true;
	/**
	 * Record where the request goes.
	 * @param {any} sent - Result of `request`.
	 * @returns {void}
	 */
	const note = (sent) => {
		meter.meta.model = sent.body.model ?? null;
		meter.meta.upstream = sent.upstream;
		// A converted reply carries numbers the converter wrote for the client (zeros for what the upstream did not carry, and nothing for
		// a stream that fails partway); meter the upstream's own counts, which the converter keeps on its state.
		// A native reply has no converter state to read, and the endpoint tried before (failover) may have left a source behind.
		if (sent.state.native) meter.source(null);
		else meter.source(() => sent.state.convert?.upstreamUsage, usageShape(sent.state));
	};
	/**
	 * Which sides of a converted reply's usage the upstream did not report, and so need an estimate (valid once the converter has read its reply).
	 * A side counts as reported when its field is present (a real 0 stays 0); input includes cached tokens. A usage object that is absent, or
	 * has every field absent or zero, counts as not reported at all (the meter's rule). Pass-through replies are never estimated.
	 * @param {any} sent - Result of `request`.
	 * @returns {{input: boolean, output: boolean}} True for each side that is missing.
	 */
	const gaps = (sent) => {
		if (sent.state.native) return { input: false, output: false };
		const counts = normalize(usageShape(sent.state), sent.state.convert?.upstreamUsage);
		if (counts === null) return { input: true, output: true };
		return {
			input: counts.input_tokens === null && counts.cache_read_input_tokens === null && counts.cache_creation_input_tokens === null,
			output: counts.output_tokens === null
		};
	};
	/**
	 * Input estimate for a request: the driver's tokenizer when it has one and answers, else the character estimate. The tokenizer
	 * round trip is skipped when the client will not see the usage (an OpenAI-front stream that did not ask for it), so the end of the
	 * stream is not delayed.
	 * @param {any} sent - Result of `request`.
	 * @returns {Promise<number>} Estimated prompt tokens.
	 */
	const input = async (sent) => {
		const endpoint = captured.endpoint(sent.upstream);
		const driver = captured.driver(endpoint);
		const exact =
			driver.count && !sent.state.responses && sent.state.convert?.local === undefined && !(hide && sent.state.stream)
				? await driver.count({
						endpoint,
						request: sent.body,
						path: sent.path,
						state: sent.state,
						transport,
						signal: options.signal,
						timeout: captured.config.detectTimeout
					})
				: null;
		return exact ?? estimate(sent.body);
	};
	/**
	 * The estimates for the missing sides, or null when there are none.
	 * @param {any} sent - Result of `request`.
	 * @param {number} characters - Generated characters.
	 * @returns {Promise<{input_tokens: number | null, output_tokens: number | null} | null>} Counts, null for a side that was reported.
	 */
	const counts = async (sent, characters) => {
		const gap = gaps(sent);
		if (!gap.input && !gap.output) return null;
		return { input_tokens: gap.input ? await input(sent) : null, output_tokens: gap.output ? output(characters) : null };
	};
	/**
	 * Build the error reply for an upstream failure and settle the meter.
	 * @param {number} status - Status.
	 * @param {any} failure - Parsed failure body.
	 * @param {Record<string,string>} headers - Upstream headers.
	 * @param {any} state - Request state.
	 * @param {"upstream_error" | "error"} reason - Report reason.
	 * @returns {any} Error reply.
	 */
	const fail = (status, failure, headers, state, reason) => {
		meter.finish(reason);
		return error(status, failure, headers, state);
	};
	/**
	 * One endpoint's turn: the call, and the single retry without images or tools, or with the JSON instruction, when that endpoint refuses them.
	 * @param {any} first - Result of `request` for the endpoint.
	 * @returns {Promise<{upstream: any, result: Response, failure?: any}>} The last request sent, its response and, when the body was read, the parsed failure.
	 */
	const attempt = async (first) => {
		let sent = first;
		let result = await call(transport, sent, options.signal, limitsNow(), captured.config.capture);
		const status = result.status;
		const wasMessages = sent.state.protocol === MESSAGES;
		const wasResponses = sent.state.protocol === RESPONSES;
		if (sent.more && ((status === 404 && wasMessages) || (MISSING.includes(status) && wasResponses))) {
			// `api: "auto"` tried a protocol the server does not have: a missing route (404, 405) or one that is not implemented (501). The next
			// protocol in line takes this request and every later one until the next detection.
			const failure = await parse(result);
			// A Messages route answers an Anthropic-shaped error for an unknown model but FastAPI's `{"detail":"Not Found"}` when the route is
			// missing (vLLM before 0.11.1): only the second means the route is not there. An Anthropic upstream's own 404 is never "missing".
			if (wasMessages && failure?.type === "error") return { upstream: sent, result, failure };
			remember(captured.state, sent.upstream, sent.state.protocol);
			const next = wasMessages ? "messages" : "responses";
			const name = wasMessages ? "Messages API (/v1/messages)" : "Responses API (/v1/responses)";
			announce({
				type: "fallback",
				kind: next,
				level: "warn",
				message: `Upstream ${sent.upstream}: ${name} answered ${status}; sent the request over the next protocol, and will do so for this upstream until the next detection. Set api on this upstream (for example "chat") to skip the first attempt.`,
				endpoint: sent.upstream,
				model: sent.body.model,
				status,
				reason: String(parseError(failure, status).message).trim().slice(0, 500),
				action: wasMessages ? "conversion" : "chat"
			});
			sent = await request(body, { ...ask, endpoint: sent.upstream, retry: true });
			note(sent);
			return { upstream: sent, result: await call(transport, sent, options.signal, limitsNow(), captured.config.capture) };
		}
		const others = status === 400 && [sent.images, sent.tools].some((part) => part.sent && part.retry);
		// The schema that stands in for `json_object` is retried on a 400 or 422 whatever the message says: servers word it differently.
		const schema = (status === 400 || status === 422) && sent.json.sent && sent.json.retry;
		if (!result.ok && (others || schema)) {
			// A text-only model, or a vLLM server without tool parsing, behind an OpenAI-protocol upstream: ask once more without what it
			// refused. A refused image is remembered for the model; a refused tool list is not (the server may be restarted with the flags).
			const failure = await parse(result);
			const message = parseError(failure, status).message;
			const retry = {};
			if (status === 400 && sent.images.sent && sent.images.retry && images.refused(message)) {
				textOnly.add(sent.images.key);
				retry.images = false;
			} else if (status === 400 && sent.tools.sent && sent.tools.retry && tools.refused(message)) retry.tools = false;
			else if (schema) retry.jsonObject = "instruction";
			if (!("images" in retry || "tools" in retry || "jsonObject" in retry)) return { upstream: sent, result, failure };
			const original = { upstream: sent, result, failure };
			if ("images" in retry || "tools" in retry) {
				// The image and tool retries are announced when they are made; the JSON one only once it is known to have worked (below).
				const part = "images" in retry ? "images" : "tools";
				announce({
					type: "fallback",
					kind: part,
					level: "warn",
					message: `Upstream ${sent.upstream}: ${sent.state.model} refused ${part === "images" ? "images" : "tools"} (${status}: "${String(message).trim().slice(0, 500)}"); sent the request again without them.`,
					endpoint: sent.upstream,
					model: sent.body.model,
					status,
					reason: String(message).trim().slice(0, 500),
					action: part === "images" ? "text-only" : "without-tools"
				});
			}
			sent = await request(body, { ...ask, ...retry, endpoint: sent.upstream, retry: true });
			note(sent);
			result = await call(transport, sent, options.signal, limitsNow(), captured.config.capture);
			if (schema && "jsonObject" in retry) {
				if (!result.ok) {
					// The instruction fared no better, so the schema was not the problem: the caller gets the original error and nothing is remembered.
					drop(result.body);
					note(original.upstream);
					return original;
				}
				// The retry worked, which is what shows the schema was refused: remember it, and log the upstream's own words.
				jsonInstruction.add(original.upstream.json.key);
				announce({
					type: "fallback",
					kind: "json_object",
					level: "warn",
					message: `Upstream ${original.upstream.upstream}: ${original.upstream.state.model} rejected the json_object schema emulation (${status}: "${String(message).trim().slice(0, 500)}"); sent it as a system instruction instead. Set jsonObject: "instruction" on this upstream to skip the first attempt.`,
					endpoint: original.upstream.upstream,
					model: original.upstream.body.model,
					status,
					reason: String(message).trim().slice(0, 500),
					action: "instruction"
				});
			}
		}
		return { upstream: sent, result };
	};
	// Endpoints that name a health path are asked whether they are ready before the pool is ordered (only for a model with more than one endpoint).
	await refresh(captured, body, options.signal);
	// `send` takes the in-flight slot when the endpoint is picked (see `request`), so concurrent requests see each other.
	let upstream = await request(body, { ...ask, hold: true });
	const names = upstream.pool;
	let turn = 0;
	// Timeouts apply only to endpoints that have pool mates to fail over to; a lone endpoint keeps the transport's no-timeout behaviour.
	const limits = names.length > 1 ? captured.config.pool : null;
	// The last untried endpoint has nothing to fail over to, so a slow first token must not become a 502 there: only the connect timeout applies.
	const limitsNow = () =>
		limits && { connectTimeout: limits.connectTimeout, headersTimeout: turn + 1 < names.length ? limits.headersTimeout : 0 };
	// The endpoint whose in-flight slot this request holds.
	let held = captured.endpoint(upstream.upstream);
	const release = () => held.health.inflight--;
	let result;
	let failure;
	// The id of the first attempt's record (shared by every attempt of this request) and the number of attempts made.
	let group = null;
	let tried = 0;
	/**
	 * Start the capture record of the attempt just made (the shape `lib/record` takes).
	 * @param {Record<string,string>} [headers] - Response headers of the attempt.
	 * @returns {any} Recorder.
	 */
	const begin = (headers) => {
		const recorder = record(captured, {
			client: taken,
			// The text the attempt sent; an attempt answered without a request has none yet.
			upstream: take(captured.config, upstream.body, upstream.text),
			sent: upstream,
			front: meter.meta.front,
			requested: meter.meta.requested,
			headers,
			log: options.log,
			exchange: group,
			attempt: tried
		});
		group ??= recorder.id;
		return recorder;
	};
	/**
	 * Capture an attempt that did not produce the reply: the status, headers and body of a 5xx, or the message of an unreachable upstream.
	 * The body is read only when capture is on. A body that cannot be read is recorded as null and never affects the request.
	 * @param {string} [failover] - Why the request moved on to the next endpoint, omitted for the final failure.
	 * @returns {Promise<void>} Resolves once the record is handed over.
	 */
	const keep = async (failover) => {
		const recorder = begin();
		if (!recorder.on) return;
		if (result === undefined) return recorder.attempt({ error: failure.message }, failover);
		let text = null;
		try {
			text = failure ?? (await parse(result));
		} catch {
			// A body that cannot be read is recorded as null.
		}
		recorder.attempt({ status: result.status, headers: http.plain(result.headers), body: text }, failover);
	};
	/**
	 * Give up on a failed attempt that another request was to replace: capture it (which reads the body), then drop its body without waiting.
	 * @param {string} [failover] - Why the request moved on to the next endpoint, omitted when it goes no further.
	 * @returns {Promise<void>} Resolves once the record is handed over.
	 */
	const abandon = async (failover) => {
		await keep(failover);
		drop(result?.body);
	};
	try {
		for (;;) {
			const endpoint = held;
			endpoint.health.requests++;
			tried++;
			note(upstream);
			// Only a connection error (or timeout) or a 5xx before the first byte of the reply moves on to the next endpoint of the pool; 4xx,
			// the abort of the caller and anything that happens once the reply has started never do.
			let reason = null;
			try {
				({ upstream, result, failure } = await attempt(upstream));
				if (!result.ok && result.status >= 500) {
					reason = `HTTP ${result.status}`;
					announce({
						type: "error",
						kind: "upstream",
						level: "error",
						message: `Upstream ${endpoint.name} answered HTTP ${result.status}`,
						endpoint: endpoint.name,
						model: upstream.body.model,
						status: result.status
					});
				}
			} catch (cause) {
				if (!(cause instanceof TranslatorError) || cause.code !== "upstream_unreachable") throw cause;
				reason = cause.message;
				result = undefined;
				failure = cause;
				announce({
					type: "error",
					kind: "transport",
					level: "error",
					message: cause.message,
					endpoint: endpoint.name,
					model: upstream.body.model
				});
			}
			if (reason === null) {
				pool.succeeded(endpoint);
				break;
			}
			pool.failed(captured.config, endpoint, reason);
			// The next endpoint that still serves the model (the pool is recomputed per request, so a member may have dropped out meanwhile).
			let next = null;
			while (next === null && !options.signal?.aborted && turn + 1 < names.length) {
				try {
					next = await request(body, { ...ask, endpoint: names[++turn], hold: true });
				} catch (cause) {
					if (!(cause instanceof TranslatorError) || cause.code !== "endpoint_not_in_pool") {
						// The next request cannot be built: this error is the caller's. The failed attempt is still recorded and closed, but it is not
						// waited for: a 5xx body read for the record can be slow or never end, and the error must not wait for it. Nothing `abandon`
						// reads (`result`, `failure`, `upstream`, `tried`) changes after this, because the throw leaves the loop, and `allSettled`
						// keeps a failure of it to itself.
						void Promise.allSettled([abandon()]);
						throw cause;
					}
				}
			}
			if (next === null) {
				// Nothing left to try: the last endpoint's failure is the reply.
				if (result === undefined) {
					await keep();
					throw failure;
				}
				break;
			}
			await abandon(reason);
			announce({
				type: "failover",
				level: "warn",
				message: `Upstream ${endpoint.name} failed (${reason}); trying ${next.upstream}`,
				from: endpoint.name,
				to: next.upstream,
				model: next.body.model,
				reason
			});
			release();
			held = captured.endpoint(next.upstream);
			upstream = next;
		}
	} catch (cause) {
		release();
		throw cause;
	}
	// The slot is held until the reply is over (the meter settles for every outcome; a stream nobody reads never does).
	const slot = held;
	held = null;
	meter.usage.then(() => slot.health.inflight--);
	const headers = http.plain(result.headers);
	const recorder = begin(headers);
	if (!result.ok) {
		const rejected = failure ?? (await parse(result));
		recorder.reply(result.status, headers, rejected);
		return fail(result.status, rejected, headers, upstream.state, "upstream_error");
	}
	if (upstream.state.stream) {
		// A driver whose server streams event stream frames (Amazon Bedrock) has the decoded events captured, not the binary frames.
		const frames =
			captured.driver(captured.endpoint(upstream.upstream)).info.frames === "eventstream"
				? upstream.state.protocol === CONVERSE
					? "converse"
					: "invoke"
				: undefined;
		const events = stream(recorder.raw(result.body, frames), upstream.state);
		const client = upstream.state.native
			? events
			: estimating(meter.meta.front, events, {
					gaps: () => gaps(upstream),
					input: () => input(upstream),
					report: (counts) => meter.estimate(counts)
				});
		/**
		 * Announce a failure of the stream after it started (the meter decides what is one).
		 * @param {any} [failure] - Error body of the failure, the value the stream threw, or nothing for a stream that ended without its end marker.
		 * @param {boolean} [threw] - `failure` is a thrown value, which can be anything, and not an error body the upstream sent.
		 * @returns {void}
		 */
		const lost = (failure, threw) => {
			// The upstream answered 200, so a failure with no message of its own must not be worded as an HTTP status.
			const unknown = "the upstream gave no reason";
			const reason =
				failure === undefined && !threw
					? "the stream ended without its end marker"
					: (threw ? thrown(failure, unknown) : parseError(failure, 502, "")).message.trim().slice(0, 500) || unknown;
			announce({
				type: "error",
				kind: "stream",
				level: "error",
				message: `Upstream ${upstream.upstream} failed after the stream started: ${reason}`,
				endpoint: upstream.upstream,
				model: upstream.body.model,
				reason
			});
		};
		// A stream closed before its first read never runs the chain over the body, so the body is dropped here.
		const unread = closing(/** @type {AsyncGenerator<any, void, undefined>} */ (client), [], () => drop(result.body));
		return { status: 200, headers: SSE_HEADERS, stream: recorder.events(meter.track(unread, options.signal, hide, lost)) };
	}
	const parsed = await parse(result);
	recorder.reply(result.status, headers, parsed);
	if (parsed === null || typeof parsed !== "object") {
		announce({
			type: "error",
			kind: "upstream",
			level: "error",
			message: `Upstream ${upstream.upstream} returned a body that is not JSON`,
			endpoint: upstream.upstream,
			model: upstream.body.model,
			status: 502
		});
		return fail(502, "The upstream returned a body that is not JSON", headers, upstream.state, "error");
	}
	const client = await response(parsed, upstream.state);
	const estimated = await counts(upstream, bodyLength(meter.meta.front, client));
	if (estimated) {
		client.usage = patch(meter.meta.front, client.usage, estimated);
		meter.estimate(estimated);
	}
	meter.json(client);
	meter.finish("done");
	return { status: 200, headers: { "content-type": "application/json" }, body: client };
}

/**
 * The shape of the upstream usage a converter keeps on its state: Chat Completions usage for an upstream that speaks Chat Completions or the
 * Responses API (whose usage is converted to that shape) or for the Anthropic front, Anthropic usage reported the OpenAI way otherwise.
 * @param {any} state - The `state` returned by `request`.
 * @returns {"openai" | "folded"} Shape.
 */
function usageShape(state) {
	return state.front === "anthropic" || state.responses ? "openai" : "folded";
}

/**
 * One upstream call; connection failures and timeouts become `upstream_unreachable`.
 * @param {Function} transport - Fetch-compatible transport.
 * @param {any} upstream - Result of `request`.
 * @param {AbortSignal | undefined} signal - Abort signal.
 * @param {{connectTimeout: number, headersTimeout: number} | null} [limits] - Pool timeouts in ms (0 is off), or null for none.
 * @param {any} [keep] - The `capture` setting: when it is on, the JSON text sent is kept as `upstream.text`.
 * @returns {Promise<Response>} Upstream response (or, for a conversion that already has the reply, one made from it).
 */
async function call(transport, upstream, signal, limits = null, keep = false) {
	// A conversion that already has the reply (`state.convert.local`, a reply in the upstream protocol's shape) is answered here, with no request.
	const local = upstream.state.convert?.local;
	if (local !== undefined) {
		const stream = upstream.state.stream === true;
		return new Response(stream ? `data: ${JSON.stringify(local)}\n\n` : JSON.stringify(local), {
			status: 200,
			headers: { "content-type": stream ? "text/event-stream" : "application/json" }
		});
	}
	let timer;
	let late = false;
	let guarded = signal;
	if (limits && limits.headersTimeout > 0) {
		// Aborts the request when no response headers arrive in time; the timer stops at the headers, so the body is never capped.
		const timeout = new AbortController();
		guarded = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
		timer = setTimeout(() => {
			late = true;
			timeout.abort();
		}, limits.headersTimeout);
	}
	try {
		const text = JSON.stringify(upstream.body);
		// For the capture record: what was sent, whatever happens to the objects afterwards. Not kept without capture, because an open stream
		// holds on to its request.
		if (keep) upstream.text = text;
		return await transport(upstream.url, {
			method: upstream.method,
			headers: upstream.headers,
			body: text,
			signal: guarded,
			redirect: "error",
			...(limits && limits.connectTimeout > 0 ? { connectTimeout: limits.connectTimeout } : {})
		});
	} catch (cause) {
		if (signal?.aborted) throw cause;
		const why = late ? `no response headers within ${limits.headersTimeout} ms` : thrown(cause, NO_REASON).message;
		throw new TranslatorError(`Could not reach the upstream (${upstream.upstream}): ${why}`, {
			code: "upstream_unreachable",
			status: 502,
			details: { cause }
		});
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Read a fetch response body as JSON, falling back to its text, or null when empty.
 * @param {Response} result - Fetch response.
 * @returns {Promise<*>} Parsed body.
 */
async function parse(result) {
	const text = await result.text();
	try {
		return JSON.parse(text);
	} catch {
		return text === "" ? null : text;
	}
}
