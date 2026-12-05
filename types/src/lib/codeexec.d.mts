/**
 * The `code_execution_*` executor for the server tool runner.
 * @param {object} options - Options.
 * @param {{name?: string, run: Function, files?: {read: Function, write: Function}}} options.sandbox - Sandbox adapter.
 * @param {number} [options.timeout] - Time limit of one run in ms (default 30000); a longer run is answered with `execution_time_exceeded`.
 * @param {number} [options.maxOutput] - Longest stdout, longest stderr and longest viewed file, in characters (default 20000); more is cut.
 * @param {RegExp | string} [options.type] - Tool types served (default `/^code_execution_/`).
 * @returns {import("./servertools.mjs").ServerToolExecutor} The executor.
 * @throws {TranslatorError} `INVALID_CONFIG` for a sandbox with no `run` function, a `files` object without `read` and `write`, or a `timeout` / `maxOutput` that is not a positive whole number.
 */
export function codeExecution({ sandbox, timeout, maxOutput, type }?: {
    sandbox: {
        name?: string;
        run: Function;
        files?: {
            read: Function;
            write: Function;
        };
    };
    timeout?: number;
    maxOutput?: number;
    type?: RegExp | string;
}): import("./servertools.mjs").ServerToolExecutor;
