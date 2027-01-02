# Events and logging

Everything the library would log is also an event the application can subscribe to, so it can log it, count it or react to it. Events and logging are separate switches: events are on by default, logging is off by default, so the library is quiet unless it is asked to write logs.

## Subscribing

```js
import { createTranslator } from "@cldmv/llm-translator";

const translator = await createTranslator({
	upstreams: ["http://gpu-box:8000"],
	// One callback registered before startup, so it also sees the startup events (the PDF libraries and the detection run before createTranslator returns).
	onEvent: (event) => metrics.count(event.type)
});

const stop = translator.events.on("fallback", (event) => console.log(event.endpoint, event.status, event.reason));
translator.events.on("*", (event) => audit.write(event));
stop(); // or translator.events.off("fallback", listener)
```

- `translator.events.on(name, fn)` returns a function that removes the listener. `translator.events.off(name, fn)` removes it by reference and ignores a listener that is not subscribed.
- `"*"` receives every occurrence once (not once per general event it also fires).
- `onEvent` is a single callback in the config. It is registered as a `"*"` listener before anything else runs.
- `events: false` in the config turns emitting off entirely: no listener is called, `onEvent` included. Logging does not depend on it.
- Events fire on every occurrence. Only the console output is once per message.
- Listeners only observe. One that throws, or returns a promise that rejects, is caught and can never affect a request. The failure is reported once through logging (when logging is on), and never as an event, so it cannot loop.

## What an event looks like

Every event has the same payload shape, whichever listener receives it:

```js
{ type, kind?, level, message, time, ...details }
```

| Field     | Meaning                                                                        |
| --------- | ------------------------------------------------------------------------------ |
| `type`    | The specific event name (see the catalogue).                                   |
| `kind`    | Optional sub-kind within the type, for example `json_object` for a `fallback`. |
| `level`   | `"debug"`, `"info"`, `"warn"` or `"error"`.                                    |
| `message` | Human readable text. This is what the console prints.                          |
| `time`    | Milliseconds since the epoch (`Date.now()`).                                   |
| details   | Fields specific to the event, listed below.                                    |

One occurrence fires its specific event first, then the general events that fit, then `"*"`, all with the same payload object:

- `log` fires for everything.
- `warning` fires for every event with level `warn`.
- `error` fires for every event with level `error`.

A json_object fallback, for instance, fires `fallback`, then `warning`, then `log`, then `"*"`:

```js
{
	type: "fallback", kind: "json_object", level: "warn",
	message: 'Upstream local: qwen3 rejected the json_object schema emulation (400: "..."); sent it as a system instruction instead. ...',
	time: 1730000000000,
	endpoint: "local", model: "qwen3", status: 400, reason: "<upstream text>", action: "instruction"
}
```

## Catalogue

General events:

| Event     | Fires for                                                                                                                                                            |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `log`     | Every event, whatever its level.                                                                                                                                     |
| `warning` | Every event with level `warn`: everything that printed a console warning before, plus the new warnings.                                                              |
| `error`   | Real failures only: a caught exception, an upstream 5xx, a transport error, a body that is not JSON, a stream that failed after it started, or a server route error. |

Specific events (each also fires the general ones that fit its level):

| Event        | Kind                                                                                                      | Level | Details                                                            | When                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------ | --------------------------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fallback`   | `images`                                                                                                  | warn  | `endpoint`, `model`, `status`, `reason`, `action: "text-only"`     | An OpenAI-protocol upstream refused images and the request was sent again without them. `reason` is the upstream's own message.                                                                                                                                                                                                                                                                                                                   |
| `fallback`   | `tools`                                                                                                   | warn  | `endpoint`, `model`, `status`, `reason`, `action: "without-tools"` | The upstream refused tool calling (a vLLM without a tool parser) and `toolFallback` sent the request again without tools.                                                                                                                                                                                                                                                                                                                         |
| `fallback`   | `messages`                                                                                                | warn  | `endpoint`, `model`, `status`, `reason`, `action: "conversion"`    | A vLLM upstream answered 404 to `/v1/messages` (a version before 0.11.1), so the request was converted to Chat Completions and the upstream stays on conversion until the next detection.                                                                                                                                                                                                                                                         |
| `fallback`   | `responses`                                                                                               | warn  | `endpoint`, `model`, `status`, `reason`, `action: "chat"`          | An `api: "auto"` upstream answered 404, 405 or 501 to `/v1/responses`, so the request was sent over Chat Completions and the upstream stays off the Responses API until the next detection.                                                                                                                                                                                                                                                       |
| `fallback`   | `json_object`                                                                                             | warn  | `endpoint`, `model`, `status`, `reason`, `action: "instruction"`   | An Anthropic-protocol upstream refused the schema that stands in for `json_object`, and the request worked as a system instruction. Fires once the retry worked.                                                                                                                                                                                                                                                                                  |
| `health`     | `down`                                                                                                    | warn  | `endpoint`, `reason`                                               | A readiness probe found an upstream not ready (vLLM `/health` answered 5xx, or the connection failed). Requests prefer other endpoints that serve the model.                                                                                                                                                                                                                                                                                      |
| `health`     | `up`                                                                                                      | info  | `endpoint`                                                         | An upstream that was not ready answered its readiness probe again.                                                                                                                                                                                                                                                                                                                                                                                |
| `failover`   |                                                                                                           | warn  | `from`, `to`, `model`, `reason`                                    | A pool member failed (a 5xx or a connection error) and the request moves to the next one.                                                                                                                                                                                                                                                                                                                                                         |
| `servertool` | `max_uses_exceeded`, `invalid_tool_input`, `unavailable` (or the executor error's own code), `pause_turn` | warn  | `tool` (not for `pause_turn`)                                      | A server tool call was answered with its error result instead of a result (the executor was not run for the first two), or the round cap ended the turn with `pause_turn`. See [settings.md](settings.md#servertools).                                                                                                                                                                                                                            |
| `effort`     |                                                                                                           | warn  | `endpoint`, `model`, `requested`, `used`, `levels`                 | A reasoning effort was snapped to the nearest level the model lists (see [settings.md](settings.md)).                                                                                                                                                                                                                                                                                                                                             |
| `dropped`    |                                                                                                           | debug | `endpoint`, `model`, `fields`                                      | Fields the conversion or the driver left out. One per upstream request; a retry of the same request does not repeat it.                                                                                                                                                                                                                                                                                                                           |
| `detect`     | `driver`                                                                                                  | info  | `endpoint`, `url`, `driver`                                        | An upstream was bound to a driver.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `detect`     | `unreachable`                                                                                             | warn  | `endpoint`, `url`, `driver`                                        | The upstream did not answer detection and the generic driver was bound.                                                                                                                                                                                                                                                                                                                                                                           |
| `detect`     | `canvas`, `unpdf`                                                                                         | warn  | `reason`                                                           | A PDF library could not be loaded at startup.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `detect`     | `deprecated`                                                                                              | warn  | `endpoint`, `setting`                                              | A deprecated setting was read (`nativeMessages` on a vLLM upstream, read as `api`) or ignored because `api` is set.                                                                                                                                                                                                                                                                                                                               |
| `document`   | `fetch`                                                                                                   | warn  | `endpoint`, `model`, `url`, `reason`                               | A `url` document could not be fetched (`documentUrls`) and became a text note. `reason` is `allow`, `address`, `scheme`, `dns`, `network`, `redirects`, `downgrade`, `status`, `size`, `type`, `encoding`, `timeout` or `limit`; the message has the detail. `url` has no query or fragment.                                                                                                                                                      |
| `document`   | `fetched`                                                                                                 | debug | `endpoint`, `model`, `url`, `bytes`, `mediaType`                   | A `url` document was fetched.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `usage`      | `threw`, `rejected`                                                                                       | warn  |                                                                    | The `onUsage` callback threw or rejected. The reply is not affected.                                                                                                                                                                                                                                                                                                                                                                              |
| `warning`    | `toolsearch`, `reasoning`, `strict`, `driver`, `config`                                                   | warn  | `endpoint` (not for `config`), `key` (`config`)                    | A warning with no specific event: more tool definitions than the cap came back in ToolSearch results, assistant turns with tool calls have no reasoning to send back, a strict tool whose schema is outside the strict subset (it is sent without `strict`) or whose backend does not enforce strict use, or a driver's own warning (for example Ollama's context window), or (`config`) a top-level config key that is not known and is ignored. |
| `error`      | `upstream`                                                                                                | error | `endpoint`, `model`, `status`                                      | The upstream answered with a 5xx (or a body that is not JSON, reported as 502).                                                                                                                                                                                                                                                                                                                                                                   |
| `error`      | `transport`                                                                                               | error | `endpoint`, `model`                                                | The upstream could not be reached or timed out.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `error`      | `exception`                                                                                               | error |                                                                    | An exception that is not a translator error escaped `send`. An abort by the caller is not reported.                                                                                                                                                                                                                                                                                                                                               |
| `error`      | `stream`                                                                                                  | error | `endpoint`, `model`, `reason`                                      | A started stream failed: an in-band error, no end marker, or reading it threw. Once per upstream request; not for a client abort or a consumer that stops reading. `reason` is the upstream's or converter's message. A server stream that throws an unexpected error also fires `route` (a translator error does not).                                                                                                                           |
| `error`      | `route`                                                                                                   | error | `status` (for the error handler)                                   | The server hit an unexpected error: a route error, an `authorize` hook that threw, or a stream that broke after it was committed.                                                                                                                                                                                                                                                                                                                 |

An upstream 5xx that is followed by a failover fires an `error` for the failure and a `failover` for the move.

## Logging

`logs` controls what the library writes. It replaces `silent`.

| Value             | Effect                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `false` (default) | No console output and no file.                                                                                                                                                                                                                                                                                                                                           |
| `true`            | Warnings and errors go to the console as `[llm-translator] <message>`, once per message.                                                                                                                                                                                                                                                                                 |
| `"<path>"`        | Every event, at every level, is appended to the file as one JSON object per line. A relative path resolves against `process.cwd()`, and a missing directory is created. If the file cannot be opened, one notice is printed on the console and logging is off; `createTranslator` never throws for it. A write that fails later is reported once and file logging stops. |

Logging is fed from the same internal path as the events, so turning `events` off does not turn logging off, and whatever is logged can also be observed.

`silent: true` is still accepted as an alias for `logs: false`, which is the default now. It is deprecated; use `logs`. If both are given, `logs` wins.

The CLI defaults to `logs: true` so a server still shows its warnings, and `--logs [path]` and `--silent` change that (see [server.md](server.md)).

In server mode, when the Fastify `logger` is enabled, events also go to it as structured lines: `{ event }` plus the message, at the event's level. A request's events use that request's logger (so they carry its request id), and everything else uses the app logger. The existing `request.log.error` calls for unexpected route errors stay as they are, and the matching `error` event is not logged to Fastify a second time.

## Capture for debugging

`capture` records the exchanges that pass through `send` and `embeddings.send` (and so the server) for troubleshooting a new backend. It is off by default.

| Value             | Effect                                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `false` (default) | Nothing is recorded.                                                                                                                                                         |
| `"<directory>"`   | One JSON file per exchange, named `<ms>-<id>.json`, written when the reply is complete. A relative path resolves against `process.cwd()` and a missing directory is created. |
| `(record) => any` | Called with each record (an exception or a rejection is contained).                                                                                                          |

A record holds the client request, the request converted for the upstream and the upstream's reply. Every attempt at an upstream is its own record: `exchange` is shared by all attempts of one request (it is the `id` of the first attempt, so for a request that was tried once it equals `id`) and `attempt` counts them from 1.

```json
{
	"time": 1793995200000,
	"id": "9f2c1a7b3d4e",
	"exchange": "9f2c1a7b3d4e",
	"attempt": 1,
	"front": "anthropic",
	"requested": "my-alias",
	"model": "qwen3-coder",
	"endpoint": "a",
	"stream": false,
	"client": { "body": {} },
	"upstream": { "url": "http://a.test/v1/chat/completions", "headers": {}, "body": {} },
	"response": { "status": 200, "headers": {}, "body": {} }
}
```

A non-stream reply is recorded as `response.body` (parsed JSON, or the text when it is not JSON). Upstream error replies are recorded the same way. A stream is recorded when it ends, fails or is closed early, as `response.raw` (the upstream's SSE text) and `response.events` (the events sent to the client), each capped at 1,000,000 characters; `response.truncated` is `true` when either was cut. A request that moved on to another endpoint (a 5xx before the reply started, or an unreachable upstream) leaves one record per failed attempt, with `failover` set to the reason given in the `failover` event and `response` holding what the endpoint said, `{ status, headers, body }`, or `{ error: "<message>" }` when it could not be reached. The last attempt, the one that answered or the final failure that became the reply, is recorded as described above and has no `failover`. When the request for the next endpoint cannot be built (missing credentials, a field it refuses), that error is the reply and the failed attempt before it is the last record: `response` holds what the endpoint said, as for any failed attempt, and there is no `failover`. The reply does not wait for this record, so it can arrive after the reply. A failed attempt's body is only read when capture is on. A request that fails before it reaches an upstream is not recorded.

```json
{
	"id": "5a1e0c9d7b21",
	"exchange": "5a1e0c9d7b21",
	"attempt": 1,
	"endpoint": "a",
	"failover": "HTTP 503",
	"response": { "status": 503, "headers": {}, "body": { "error": { "message": "busy" } } }
}
```

The bodies are each request as it was sent: `client.body` is what `send` was given, as it was at the call, and `upstream.body` is what that attempt sent (when a retry on the same server cannot reach it, the record shows the request before the retry). A request that runs as several sends (server tool rounds, `n` choices against a server without it) records each send as a request of its own, as it was when that send started. Changing the object after the call does not change a record, and a callback gets plain JSON data of its own, not the caller's objects: changing it affects neither the request nor another record. A body JSON cannot write (a cycle, a BigInt, a getter or `toJSON` that throws) is `null` in the record and reported as a `warning`; the request goes on as it would without capture. A number too large for JavaScript (written with `JSON.rawJSON`) is sent exactly but shows rounded in the record.

`embeddings.send` is captured the same way, with `front: "openai"` and `stream: false`: the upstream request and its JSON reply, credentials redacted, and one record per attempt. An embeddings request that is rejected before any upstream is tried (an invalid body, an unknown model, a model only Anthropic-protocol upstreams serve) is not recorded.

Credentials are never written: the value of any header whose name contains `key`, `token`, `secret`, `auth`, `cookie` or `password` (case-insensitive; this covers `authorization`, `proxy-authorization`, `x-api-key` and `api-key`) is replaced by `[redacted]`, in the upstream request and the upstream reply. Bodies are recorded as they are, so treat the files as sensitive: they contain prompts and completions.

A capture that cannot be written, or a callback that throws, is reported as a `warning` event with `kind: "capture"` and never changes the reply.

## Upgrade note

Warnings no longer print by default. An application that relied on the console warnings should pass `logs: true`, or subscribe to `warning`.
