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
export function send(body: any, options?: any): Promise<{
    status: number;
    headers: Record<string, string>;
    body: any;
    usage: Promise<any>;
} | {
    status: number;
    headers: Record<string, string>;
    stream: AsyncIterable<{
        event?: string;
        data: any;
    }>;
    usage: Promise<any>;
}>;
