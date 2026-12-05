/**
 * The `tool_search_tool_*` executor for the server tool runner.
 * @param {object} [options] - Options.
 * @param {number} [options.count] - Tools returned when the model sets no `limit` (default 5).
 * @param {number} [options.timeout] - Time limit of one regex search in ms (default 1000); a pattern that runs longer is answered with `execution_time_exceeded`.
 * @param {RegExp | string} [options.type] - Tool types served (default `/^tool_search_tool_(regex|bm25)_/`).
 * @returns {import("./servertools.mjs").ServerToolExecutor} The executor.
 * @throws {TranslatorError} `INVALID_CONFIG` for a `count` or `timeout` that is not a positive whole number.
 */
export function toolSearch({ count, timeout, type }?: {
    count?: number;
    timeout?: number;
    type?: RegExp | string;
}): import("./servertools.mjs").ServerToolExecutor;
