#!/bin/bash
# Run Claude Code against the translator inside an ISOLATED home, so a scenario never touches the real ~/.claude, its
# credentials or its history. Usage:
#
#   tools/e2e/claude.sh <log-name> [VAR=value ...] -- <claude arguments...>
#
# stdout, stderr and the exit code go to $E2E_DIR/logs/<log-name>.{out,err,exit}.
#
# Environment: E2E_DIR (default <repo>/tmp/e2e), PORT (translator port, default 8787), MODEL (model name the translator
# serves, default qwen3-1.7b), CLAUDE_BIN (default `claude` from PATH).
#
# `--dangerously-skip-permissions` is passed ONLY by callers that opt in. This script does NOT sandbox Claude Code: HOME is a scratch
# home and the working directory a scratch project, but the process still runs as your Unix user, so an unattended tool call can read
# and write anything that user can (the real home, the checkout, ssh keys). Use it only on a machine where that is acceptable, never on
# a shared one. `interactive.mjs` runs Claude Code in a bubblewrap box instead.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DIR=${E2E_DIR:-$HERE/../../tmp/e2e}
mkdir -p "$DIR/cc-home" "$DIR/cc-work" "$DIR/logs"
DIR=$(cd "$DIR" && pwd)
model=${MODEL:-qwen3-1.7b}

name=${1:?usage: claude.sh <log-name> [VAR=value ...] -- <claude arguments...>}
shift
extra=()
while [ "${1:-}" != "--" ]; do
	[ $# -gt 0 ] || { echo "missing -- before the claude arguments" >&2; exit 2; }
	extra+=("$1")
	shift
done
shift

# A relative CLAUDE_BIN is made absolute before the cd below (links are NOT resolved: a version manager's shim has to run as it is), and
# must be executable. Whatever goes wrong before Claude Code starts still writes <name>.exit, so a caller that reads it finds an answer.
fail() {
	echo "$1" | tee "$DIR/logs/$name.err" >&2
	echo "$2" > "$DIR/logs/$name.exit"
	exit "$2"
}
claude_bin=${CLAUDE_BIN:-claude}
case "$claude_bin" in
	/*) ;;
	*/*) claude_bin=$PWD/$claude_bin ;;
esac
command -v "$claude_bin" > /dev/null 2>&1 || fail "CLAUDE_BIN \"$claude_bin\" is not an executable file or a command on PATH" 2
cd "$DIR/cc-work" || exit 1
# `env -i` drops every inherited variable (API keys, the real HOME, proxy settings); only what claude-env.mjs lists is visible, and
# interactive.mjs takes the same list. API_TIMEOUT_MS is generous there because a CPU model needs minutes per turn.
mapfile -d '' -t vars < <(E2E_DIR="$DIR" PORT="${PORT:-8787}" MODEL="$model" node "$HERE/claude-env.mjs")
# claude-env.mjs failing (no node on PATH) must not start Claude Code without HOME and the base URL.
printf '%s\n' "${vars[@]}" | grep -q '^HOME=' && printf '%s\n' "${vars[@]}" | grep -q '^ANTHROPIC_BASE_URL=' \
	|| fail "claude-env.mjs did not produce HOME and ANTHROPIC_BASE_URL; is node on PATH?" 2
env -i "${vars[@]}" "${extra[@]}" "$claude_bin" "$@" > "$DIR/logs/$name.out" 2> "$DIR/logs/$name.err"
code=$?
echo "$code" > "$DIR/logs/$name.exit"
exit "$code"
