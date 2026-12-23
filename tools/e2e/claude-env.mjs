/**
 *
 *	@Project: @cldmv/llm-translator
 *	@Filename: tools/e2e/claude-env.mjs
 *	@Date: 2026-12-22T00:00:00-08:00 (1797926400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-22T00:00:00-08:00 (1797926400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The isolated environment Claude Code runs in for the end-to-end scenarios. `claude.sh` (print mode) and `interactive.mjs`
 * (the tmux session) both take it from here, so the two cannot drift apart. Nothing is inherited from the caller except `PATH`: no API
 * keys, no real `HOME`, no proxy settings. `HOME` and the XDG folders point into `E2E_DIR/cc-home`.
 *
 * Run as a script it prints the variables as `NAME=value` entries separated by NUL bytes (`claude.sh` reads them back with `mapfile -d ''`).
 *
 * Environment: `PORT` (translator port, default 8787), `MODEL` (model name the translator serves, default qwen3-1.7b), `E2E_DIR` (see paths.mjs).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dir } from "./paths.mjs";

/**
 * The variables of the isolated environment.
 * @param {{port?: number|string, model?: string, home?: string, extra?: Record<string, string>}} [options] - Translator port, served model, home folder (default `E2E_DIR/cc-home`) and extra variables.
 * @returns {Record<string, string>} Environment for `env -i`.
 */
export function claudeEnv({
	port = process.env.PORT ?? 8787,
	model = process.env.MODEL ?? "qwen3-1.7b",
	home = path.join(dir, "cc-home"),
	extra = {}
} = {}) {
	return {
		PATH: process.env.PATH ?? "",
		HOME: home,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		XDG_CACHE_HOME: path.join(home, ".cache"),
		ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
		ANTHROPIC_AUTH_TOKEN: "test",
		ANTHROPIC_MODEL: model,
		ANTHROPIC_DEFAULT_OPUS_MODEL: model,
		ANTHROPIC_DEFAULT_SONNET_MODEL: model,
		ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
		// A CPU model needs minutes per turn.
		API_TIMEOUT_MS: "3600000",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		DISABLE_AUTOUPDATER: "1",
		CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096",
		...extra
	};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	for (const [name, value] of Object.entries(claudeEnv())) process.stdout.write(`${name}=${value}\0`);
}
