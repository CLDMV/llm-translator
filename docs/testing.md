# Testing

## Unit and integration tests

`npm test` runs the vitest suite followed by the built-package check, and `npm run coverage` is the full gate (100% of `src/`, no ignore pragmas). Tests live under `tests/`, run against fake upstreams (`tests/helpers/fake-server.mjs`) and never need a model. Targeted runs go through the runner: `npm run coverage` or `node tests/run-vitest.mjs <pattern>`.

## End-to-end harness against a real model

`tools/e2e/` holds the scripts used to run the translator against a real vLLM and a real Claude Code. The folder is not part of the npm package (`files` ships only `dist/` and `types/`) and coverage only measures `src/`. Everything the scripts create lives under `E2E_DIR`, by default `tmp/e2e` (gitignored): `models/`, `hf/` and `vllmcache/` for vLLM, `logs/`, an isolated Claude Code home in `cc-home/` and the scratch project in `cc-work/`.

| Script                                                | Purpose                                                                                                                                                                                                    |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools/e2e/vllm.sh`                                   | Starts vLLM (CPU build) in Docker on `127.0.0.1:8100`.                                                                                                                                                     |
| `tools/e2e/fake-vllm.mjs`                             | A scripted vLLM-like server (port `FAKE_PORT`, default 8102) that answers the probes and replays Read/Write tool calls. `FAKE_DELAY_MS` delays every chat answer.                                          |
| `tools/e2e/log-proxy.mjs`                             | Reverse proxy `LISTEN` (8101) to `TARGET` (a port on 127.0.0.1, default 8100, or an `http://host:port` URL) that logs every request and response body to `logs/<LOG>.jsonl`.                               |
| `tools/e2e/openai-sdk.mjs`                            | Drives the OpenAI front with the official `openai` SDK (installed in a scratch folder named by `OPENAI_SDK`) and prints one PASS/FAIL line per check.                                                      |
| `tools/e2e/claude.sh`                                 | Runs Claude Code with an isolated home against the translator and stores stdout, stderr and the exit code in `logs/`.                                                                                      |
| `tools/e2e/interactive.mjs`                           | Drives the interactive Claude Code UI in a bubblewrap box and a tmux session through the translator (30+ turns, compaction, subagents, Esc, resume) and prints one PASS/FAIL/NOT EXERCISED line per check. |
| `tools/e2e/claude-env.mjs`                            | The isolated environment shared by `claude.sh` and `interactive.mjs`.                                                                                                                                      |
| `tools/e2e/sandbox.mjs`                               | The bubblewrap box `interactive.mjs` runs Claude Code in, and the probe that shows from inside it what is reachable.                                                                                       |
| `tools/e2e/relay-pod.mjs`, `tools/e2e/relay-host.mjs` | The two halves of the upstream relay: an HTTP server on the pod's loopback, and the forwarder on the machine that reaches the model server.                                                                |
| `tools/e2e/status.mjs <port>`                         | Prints `/v1/models` of a server, to check that it is up.                                                                                                                                                   |

### Running vLLM on a CPU

Put the model files in `tmp/e2e/models/<name>` (for example `Qwen3-1.7B`; downloading with the host's `curl` or `huggingface-cli` is far faster than letting the container fetch them), then:

```bash
tools/e2e/vllm.sh                 # MODEL=Qwen3-1.7B SERVED=qwen3-1.7b by default
node tools/e2e/status.mjs 8100    # answers once the model is loaded
```

The script runs this command (image `vllm/vllm-openai-cpu:v0.32.0-x86_64`, which needs AVX2):

```bash
docker run -d --name llmt-vllm \
  -p 127.0.0.1:8100:8000 --shm-size=4g \
  --memory=20g --memory-swap=20g --cpuset-cpus=0-7 \
  --cap-add SYS_NICE --security-opt seccomp=unconfined \
  -v "$E2E_DIR/models:/models:ro" -v "$E2E_DIR/hf:/root/.cache/huggingface" -v "$E2E_DIR/vllmcache:/root/.cache/vllm" \
  -e HF_HUB_OFFLINE=1 \
  -e VLLM_EXECUTE_MODEL_TIMEOUT_SECONDS=14400 -e VLLM_ENGINE_ITERATION_TIMEOUT_S=7200 -e VLLM_RPC_TIMEOUT=7200000 \
  -e VLLM_CPU_KVCACHE_SPACE=8 -e VLLM_CPU_OMP_THREADS_BIND=0-3 \
  vllm/vllm-openai-cpu:v0.32.0-x86_64 \
  --model /models/Qwen3-1.7B --served-model-name qwen3-1.7b --dtype bfloat16 \
  --max-model-len 32768 --max-num-batched-tokens 1024 --max-num-seqs 2 \
  --enable-auto-tool-choice --tool-call-parser hermes --reasoning-parser qwen3 --enable-prompt-tokens-details
```

Notes from running it on a loaded machine:

- The three `VLLM_*_TIMEOUT` variables matter. vLLM kills its engine when one step takes longer than 300 seconds, and a Claude Code request (a system prompt plus around 20 tool schemas, tens of thousands of tokens) takes far longer than that to prefill on a CPU. The values above allow hours.
- `--max-num-batched-tokens 1024 --max-num-seqs 2` shorten the warm-up compile. Keep the memory limit above the model size plus the KV cache (`VLLM_CPU_KVCACHE_SPACE`, in GiB); if the host swaps, weights get paged out and every request slows down further.
- Prefill ran at roughly 10 tokens per second for a 1.7B model on a shared 4-core slice, so a full-size Claude Code turn takes 20 to 40 minutes. The harness is for correctness, not for timing.
- Do not restart the container to fix a slow request; the compile cache in `vllmcache/` is reused, but the warm-up still costs minutes.

### The stream watchdog lesson

Claude Code aborts and retries a request when no streaming event arrives for 300 seconds (a warning at 150 seconds). `event: ping` does not count: only real events such as `content_block_delta` reset the timer. vLLM sends response headers with the first token, so a long prefill leaves the connection silent, and a retry restarts the prefill from scratch, which on a CPU never converges. Two things in the translator exist because of this: the transport has no timeouts (Node's `fetch` gives up on missing headers after 300 seconds), and the server commits to the stream early with `message_start`, an empty thinking block and empty-delta keep-alives (see [server.md](server.md) and decision D-24 in [decisions.md](decisions.md)). `FAKE_DELAY_MS=700000 node tools/e2e/fake-vllm.mjs` reproduces the situation in a few minutes without a model.

### Running the Claude Code scenarios

```bash
node --conditions=llm-translator-dev src/bin/llm-translator.mjs --upstream http://127.0.0.1:8100 --port 8787 &
mkdir -p tmp/e2e/cc-work && printf 'Project notes\n' > tmp/e2e/cc-work/notes.txt

tools/e2e/claude.sh plain -- -p "What is the capital of France?" --output-format json
tools/e2e/claude.sh notes -- -p "Read notes.txt and summarise it" --output-format json --dangerously-skip-permissions
tools/e2e/claude.sh again -- -p "And in one word?" --continue --output-format json
```

Scenarios worth running: a plain question, a Read tool loop, a Write, `--continue`, thinking, a Read of a small PDF (page text and, for a multimodal model, page images), and the default tool search against `ENABLE_TOOL_SEARCH=false` (pass it as `VAR=value` before the `--`). To see what the model actually received, put `log-proxy.mjs` between the translator and vLLM (`--upstream http://127.0.0.1:8101`) and read `tmp/e2e/logs/upstream.jsonl`.

Isolation rules the scripts enforce, and callers must keep:

- `claude.sh` runs `env -i` with `HOME` and the XDG directories pointing into `tmp/e2e/cc-home`, so the run never reads or modifies a real Claude Code configuration, credentials or history.
- `--dangerously-skip-permissions` is never added by `claude.sh`. `claude.sh` does not sandbox Claude Code: the home and the project are scratch, but the process runs as your Unix user, so an unattended tool call can read and write anything that user can. Use it only where that is acceptable, never on a shared machine; `interactive.mjs` runs Claude Code in a bubblewrap box instead (see below).
- Stop the translator, the proxy and the fake server when done (select their PIDs explicitly; a pattern-matching `pkill -f` can match its own shell). Leave the vLLM container running or remove it with `docker rm -f llmt-vllm`.

### Interactive Claude Code session

`interactive.mjs` runs Claude Code without `-p`, in a detached tmux session with its own socket, and plays a scripted session through the translator (issue [#63](https://github.com/CLDMV/llm-translator/issues/63)). It starts everything it needs on 127.0.0.1: the translator, a logging proxy between Claude Code and the translator (`client.jsonl`), a logging proxy between the translator and the upstream (`upstream.jsonl`) and, by default, `fake-vllm.mjs` as the upstream. The home and the project (a git repository) are scratch folders in a folder of their own for every run, `E2E_DIR/interactive/run-*`, built with the same isolated environment as `claude.sh` (`claude-env.mjs`). An earlier run's folder is never touched. The ports are free ones picked for the run (`PORT`, `FRONT_PORT`, `BACK_PORT` and `FAKE_PORT` set them, and a port that is taken stops the run); a helper process that exits early stops the run, and Ctrl-C, SIGTERM and SIGHUP stop the tmux server, Claude Code and every helper before the script exits. The first-run screens (theme, security notes, folder trust, bypass-permissions notice) are skipped by seeding the scratch configuration, and `--dangerously-skip-permissions` is passed on top.

#### The box

A scratch home is not a sandbox: the model's shell runs as your Unix user. So Claude Code runs in a bubblewrap box (`sandbox.mjs`), on by default. The box shows it `/usr` and `/etc` read-only, the node install and the Claude Code install read-only, the scratch project, the scratch home and a folder for the hook and debug-log files read-write, and nothing else: no real home, no repository checkout, no ssh agent, an empty environment. It has its own PID and network namespace, and the only network is a loopback port that a small relay inside the box connects to a unix socket of the proxy in front of the translator, so the model's shell can reach the translator and nothing else. A check runs before the first turn, from inside the box, and proves the real home, the checkout and a connection to a non-loopback address (this machine's own, and a documentation address) are unreachable and that the translator is reachable through the relay; if it fails, the session is not started. `SANDBOX_FAULT=home|repo|net` opens one hole on purpose so that this check can be seen to fail.

bubblewrap must work where the script runs (unprivileged user namespaces), otherwise the run stops with bubblewrap's own error. It works on an ordinary Linux machine. It does not work in a `k3s-test` pod, even with `--userns`: `unshare(1)` can create the namespaces there, but bubblewrap creates them with `clone`, which the pod's seccomp profile refuses, and every attempt ends with `bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces`. So in a pod the box cannot be used (the probe, the box check and the box itself are only exercised where bubblewrap works), and the pod is the only isolation: the model's shell sees the pod's copy of the working tree, the pod user's home and the pod network (public internet, no LAN), and nothing outside the pod. Set `E2E_NO_SANDBOX=1` there. It prints a warning and runs Claude Code as the current user with `--dangerously-skip-permissions`; never use it on a shared machine outside a pod. `claude.sh` is not sandboxed either, and its header says so.

#### Running it

The run belongs in a `k3s-test` pod, with `--no-npm-cache` (the npm cache volume is shared with other sessions' pods):

```bash
k3s-test --cpu 4 --memory 8Gi --no-npm-cache --stall 900 --timeout 3600 -- '
  npm ci && npm --prefix /tmp/cc install @anthropic-ai/claude-code@latest
  E2E_NO_SANDBOX=1 CLAUDE_BIN=/tmp/cc/node_modules/.bin/claude node tools/e2e/interactive.mjs' > tmp/e2e/run.log 2>&1
```

`CLAUDE_BIN` may be relative (it is made absolute and must be executable). On a machine where bubblewrap works the same command runs in the box without `E2E_NO_SANDBOX`.

With a real vLLM the upstream is on another network than the pod, so nothing in the pod talks to it directly; a relay joins them over `k3s-test --exec`, which passes stdin and stdout through, without `--allow-lan` or `--allow-tailnet`. The pod half (`relay-pod.mjs`) is an HTTP server on the pod's loopback that is the harness's `UPSTREAM`; the host half (`relay-host.mjs`) runs on the machine that can reach the vLLM and forwards to it:

```bash
# in the pod: the harness runs with UPSTREAM=http://127.0.0.1:8110 (it waits for the relay to come up)
# on the machine that reaches the vLLM, in the foreground, with a hard time limit:
RELAY_UPSTREAM=http://<vllm-host>:8000 node tools/e2e/relay-host.mjs -- k3s-test --exec <pod> -- 'RELAY_PORT=8110 node tools/e2e/relay-pod.mjs'
```

The pod half answers `GET /__relay/status` itself and listens only once the host half is connected, so the harness waits (`UPSTREAM_WAIT`, default 60 s) for the relay to come up. The host half forwards only `GET /v1/models`, `/version`, `/props`, `/api/version`, `/api/v0/models`, `POST /tokenize`, `/v1/tokenize`, `/v1/chat/completions` and `/v1/messages`, by exact method and path; anything else gets a 403 and a log line (method and path only). It follows no redirects, passes on only the content type and accept headers, never writes the upstream address anywhere or into an error sent to the pod, and stops at `RELAY_MAX_SECONDS` (default 7200), `RELAY_MAX_REQUESTS` (2000), `RELAY_MAX_CONCURRENT` (32) and `RELAY_MAX_BODY` (4 MiB per request). Responses stream frame by frame; a client that goes away in the pod cancels the upstream request at once; if the stream drops, every open upstream request is cancelled, the pod half answers 502 and the run's relay check fails. A slow reader in the pod pauses the whole stream until it drains. The two halves have only been run joined by pipes in one pod against the fake (set `UPSTREAM_LOG` to the fake's own log so the Esc check can see its connection close); the path between two machines through `k3s-test --exec` is untested.

#### The script

The script has 30 or more turns: reading, creating and editing files, a shell command, a search (also by shell command), parallel reads, a custom slash command (`/summarize`), `/context`, two subagents started at once, `/compact`, large-file reads that ask for the first and last line quoted, until Claude Code compacts by itself (the window is set with `AUTO_COMPACT_WINDOW`, at least 100000), a long answer that is cut short with Esc followed by a normal turn, one more subagent, `/exit` and `--resume` of the same session with two more turns. Every prompt starts with a tag such as `[t03]`. A real model ignores it; the fake upstream uses it to pick the tool calls to make, and it streams reasoning before the content of slow answers like a thinking model (`FAKE_REASONING`). Turn completion is taken from Claude Code hooks (`UserPromptSubmit`, `Stop`, `SubagentStop`, `PostCompact` and others, written to `logs/box/hooks.jsonl`), the session transcript and the two proxy logs, and a turn ends only when no upstream request is in flight and nothing has happened for two seconds. Esc is pressed three seconds after the first visible answer content (a `content` delta; reasoning does not count, because Claude Code then restores the prompt in the input box instead of writing an interruption), and the prompt box is emptied before every prompt. Pane captures of every turn, and one per second during the subagent and Esc turns, are saved in `logs/interactive/panes/` (`PRINT_PANES=1` prints the key ones).

#### Checks

A check is `PASS`, `FAIL` or `NOT EXERCISED`. The last means the session did not do what the check needs (a real model that ran the subagents one after another, or never called `count_tokens`, or did not make the edit); it says nothing about the translator, which the request and log checks judge on their own. With the fake upstream those same conditions are failures. The exit code is the number of failures, and the last line gives the not-exercised count. The checks look at structure, never at wording, so they work with a real model too:

| Check                                                             | What decides it                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the box is closed                                                 | The probe from inside the box (see above).                                                                                                                                                                                                                                                                                                                                                    |
| `turns`, `files`, `tool calls`, `slash commands`                  | Every turn completed, at least `MIN_TURNS` (30) were typed, the files have the expected content (the edits are judged by file content, whichever tool made them), every `tool_use` has a result and the search turn made one, the expanded slash command reached the upstream.                                                                                                                |
| the run stayed within its caps                                    | At most `MAX_REQUESTS` chat requests reached the upstream (default 600) and the run took at most `MAX_SECONDS` (default 3600). Past either, the session is stopped and this fails.                                                                                                                                                                                                            |
| no retries, stream idle warnings or API errors in the debug log   | The Claude Code debug logs exist, are not empty and hold no `API error (attempt n/10)`, streaming fallback, `[WARN] [Stall] stream_idle_partial` or `Stream ended without receiving any events` line, and no `StopFailure` hook fired. The patterns come from Claude Code 2.1.357; the start-up self-test only compares each with its sample, and the script warns when another version runs. |
| no failed or repeated `/v1/messages` requests                     | From `client.jsonl`, with no wording involved: none of Claude Code's `/v1/messages` requests ended non-2xx, none was sent again with the same body after a failure, and none other than the Esc turn's was closed early.                                                                                                                                                                      |
| `/compact` succeeded, auto-compaction succeeded                   | `PreCompact` and `PostCompact` hooks with the `manual` or `auto` trigger (so the two are told apart), a summary, a `compact_boundary` row in the transcript with the same trigger, and the next turn completed. A summary request whose client closes right after the end marker counts as complete.                                                                                          |
| subagent turn completed and the two subagents' streams overlapped | Two `SubagentStart` and `SubagentStop` events, each subagent made a tool call and has a final answer, and the two subagents' own upstream requests (found by their opening prompt) streamed at the same moment. Subagents that never ran at the same time are `NOT EXERCISED`; subagents that ran together without overlapping streams fail.                                                  |
| Esc released the upstream request                                 | The upstream proxy recorded the request as aborted before the stream's end marker had gone through, within `ESC_WITHIN` seconds of the Esc key; the client-side proxy saw Claude Code close its request; the fake saw that request's connection close before it finished; the transcript shows the interruption (or the prompt came back); and the next turn completed.                       |
| nothing left in flight at the end                                 | Every request in both proxy logs has an end record, measured before the session is stopped, and Claude Code exited.                                                                                                                                                                                                                                                                           |
| `count_tokens`                                                    | Every `/v1/messages/count_tokens` call Claude Code made was answered 2xx. The number is reported; zero calls is `NOT EXERCISED`.                                                                                                                                                                                                                                                              |
| resumed session has its earlier context                           | The restart reports `SessionStart` source `resume` with the same session id, and the first request after it that belongs to the same conversation (the same opening message) and carries the first prompt's tag has the turn tags of the fullest request before the exit and more messages.                                                                                                   |
| the translator logged no errors                                   | `translator.jsonl` exists, is not empty (the version detection always logs) and holds no event of level `error`.                                                                                                                                                                                                                                                                              |
| the upstream relay stayed up                                      | Only behind a relay: its status endpoint says the stream was up at the end.                                                                                                                                                                                                                                                                                                                   |

The stream idle pattern was captured from Claude Code talking directly to a server that sent a first chunk and then nothing. Through the translator the same stall does not produce it, because the translator keeps the stream alive with its own events (decision D-24), so a stalled upstream shows up as a turn that never settles (`TURN_TIMEOUT`), not as a debug-log line.

The last lines (`INFO`) give the number of upstream requests, their total and largest size and the largest reported prompt, which is the load the session puts on the model. A normal run with the fake makes about 110 upstream requests (80 of them chat completions), 6 MiB of request bodies in total, the largest a bit under 300 KiB (about 75 thousand prompt tokens), and at most two streams at once. The worst case is bounded by the caps: `MAX_REQUESTS` chat requests of at most the compaction window (about 96 thousand prompt tokens each before Claude Code compacts), two at a time, for at most `MAX_SECONDS`. A real model that loops on tool calls reaches the request cap first. Lower both caps for a shared model.

`log-proxy.mjs` writes a `first` record when the first byte of the answer arrives, `content` when the first visible answer delta arrives, `res` records with `ms`, `first_ms` and `saw_end` (whether the stream's end marker went through), and `abort` and `error` records, so a client that went away before the answer ended is visible with its timing; a client that closes right after the end marker is a normal `res` with `closed_after_end`. `fake-vllm.mjs` reports a development vLLM version in this setup (`FAKE_VERSION`), as the GPU server of the real runs does, so the translator converts to Chat Completions; its `prompt_tokens` follow the size of the request, which is what makes auto-compaction trigger by itself.

To prove the checks can fail, the harness has fault switches: `FAKE_FAULT` (`500@<tag>`, `stall@<tag>`, `nosummary`, `serialize`, `holdopen`; see `fake-vllm.mjs`), `FAKE_REASONING` (reasoning before the content, `<chunks>:<ms>`, or empty for none), `PROXY_IGNORE_CLOSE=1` (the upstream proxy ignores a client that closes, as a hop that does not pass an abort on would), `PROXY_FAIL=count_tokens` (both proxies answer URLs containing that text with a 500), `ESC_ON=first-byte`, `SANDBOX_FAULT=home|repo|net`, `MAX_REQUESTS` and `MAX_SECONDS` set low, `RESUME_MODE=new` (start a new session instead of resuming) and `CLAUDE_EXTRA_ENV` (for example `CLAUDE_STREAM_IDLE_TIMEOUT_MS=8000`).

### OpenAI SDK against vLLM

`openai-sdk.mjs` covers the OpenAI-to-OpenAI path with a real client: model listing, chat, streaming with `include_usage`, tool calls (plain and streamed, plus the follow-up turn with the tool result), a `length` cut-off, a vLLM extension field (`top_k`, `repetition_penalty`) and an unknown field (filtered by `passthroughFilter`), the single-model fallback for an unknown model name, and an invalid body. With `UPSTREAM_LOG` it also reads the `log-proxy.mjs` log to check which fields reached the upstream. The SDK is not a dependency of this repo:

```bash
npm --prefix tmp/e2e/sdk install openai@latest
LISTEN=8101 TARGET=http://<vllm-host>:8000 node tools/e2e/log-proxy.mjs &
node --conditions=llm-translator-dev src/bin/llm-translator.mjs --front openai --upstream http://127.0.0.1:8101 --port 8787 &
OPENAI_SDK=tmp/e2e/sdk MODEL=<served model> UPSTREAM_LOG=tmp/e2e/logs/upstream.jsonl node tools/e2e/openai-sdk.mjs
```

Result, December 2026: 11/11 checks pass with `openai` 7.71.0 against GLM-5.3-Flash on a GPU vLLM (0.1.dev21830). Streamed chunks carry the reasoning as `reasoning` deltas, and both the non-streaming and the streamed tool calls parse. An invalid body comes back as vLLM's own 400, with its `error.type` (`"Bad Request"`) unchanged; the SDK reads it as a normal `BadRequestError`. This run found [#234](https://github.com/CLDMV/llm-translator/issues/234) (a non-list `messages` crashed the route with a 500), fixed in v0.20.1.

### Claude Code against GLM-5.3-Flash

Result, December 2026: every scenario above passes with Claude Code 2.1.353 against GLM-5.3-Flash (NVIDIA FP4 build) on a GPU vLLM (0.1.dev21830, reasoning parser `glm45`, auto tool choice with vLLM's GLM tool parser). vLLM reports a development version, so the translator converts to Chat Completions instead of using vLLM's `/v1/messages`.

| Scenario                                         | Result                                                                                                                                                                                                                                                     |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plain question                                   | Answered in one turn.                                                                                                                                                                                                                                      |
| Read and summarise a file                        | One `Read` call, correct summary.                                                                                                                                                                                                                          |
| `--continue`                                     | Answered from the previous turn's context.                                                                                                                                                                                                                 |
| Write                                            | One `Write` call, exact file content.                                                                                                                                                                                                                      |
| Two files at once                                | Two `Read` calls in one streamed assistant turn (parallel tool calls), both results used.                                                                                                                                                                  |
| Thinking (`MAX_THINKING_TOKENS`)                 | Correct answer; the reasoning comes back as thinking blocks.                                                                                                                                                                                               |
| Read of a one-page PDF                           | Page text read; the page image goes to the model after the tool result and is used.                                                                                                                                                                        |
| Default tool search (`ENABLE_TOOL_SEARCH` unset) | 12 tools from Claude Code, 11 upstream (no placeholder). The model called `ToolSearch` with `select:NotebookEdit`, the result went up as `[Tool loaded: NotebookEdit]`, the next request offered `NotebookEdit`, and the model used it to insert the cell. |
| `deferredTools: "drop"`                          | `ToolSearch` and every deferred tool withheld; the model could not reach `NotebookEdit` and said so in text.                                                                                                                                               |
| `ENABLE_TOOL_SEARCH=false`                       | All 21 tools inline, `NotebookEdit` called directly.                                                                                                                                                                                                       |

The tool-search runs used the same prompt each time (insert a markdown cell with `NotebookEdit`, no `Write`, `Edit` or `Bash`), in a fresh copy of a one-cell notebook. Settings go under `settings` in a `--config` file; a top-level `deferredTools` key is ignored without a warning ([#250](https://github.com/CLDMV/llm-translator/issues/250)).

## Untested paths

Everything below needs a real backend, client or API key and has not been run. The runs are tracked under the epic [Real-backend validation](https://github.com/CLDMV/llm-translator/issues/62). So far single `-p` print-mode Claude Code runs against Qwen3-1.7B on a CPU vLLM (hermes and qwen3 parsers) and against GLM-5.3-Flash on a GPU vLLM, and the `openai` SDK run above, were done.

| Path                                                                                                         | Issue                                                    |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| Interactive Claude Code session: long multi-turn run, auto-compaction, subagents, the interactive UI         | [#63](https://github.com/CLDMV/llm-translator/issues/63) |
| Other model families and vLLM tool parsers (Qwen3, Qwen3-Coder, Llama 3.x, Mistral, other reasoning parsers) | [#64](https://github.com/CLDMV/llm-translator/issues/64) |
| Native `claude-*` route against the real Anthropic API (headers, streaming, pings, `count_tokens`)           | [#66](https://github.com/CLDMV/llm-translator/issues/66) |
| OpenAI front to the Anthropic API with the official `openai` SDK                                             | [#67](https://github.com/CLDMV/llm-translator/issues/67) |
| Anthropic front to the official OpenAI API                                                                   | [#69](https://github.com/CLDMV/llm-translator/issues/69) |
| Image-refusal wordings of non-vLLM backends (`src/lib/images.mjs`)                                           | [#70](https://github.com/CLDMV/llm-translator/issues/70) |
| Throughput and latency benchmark on a GPU host                                                               | [#71](https://github.com/CLDMV/llm-translator/issues/71) |

Drivers for llama.cpp, Ollama, SGLang and LM Studio ([#33](https://github.com/CLDMV/llm-translator/issues/33), [#34](https://github.com/CLDMV/llm-translator/issues/34), [#36](https://github.com/CLDMV/llm-translator/issues/36), [#37](https://github.com/CLDMV/llm-translator/issues/37)) carry the same note: they need real-backend validation when they are written. Tool search handling is also tracked in [#56](https://github.com/CLDMV/llm-translator/issues/56).

Runs that need an API key read it from a gitignored `tools/e2e/.env.local` (`.env.local` is already in `.gitignore`); the key is never committed, logged or printed.
