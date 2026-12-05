/**
 * The URLs that appeared in the conversation: in user messages (text, client tool results, documents), in the results of server tools anywhere in
 * the history, and in the results the runner produced earlier in this request.
 * @param {{model?: string, metadata?: any, messages?: any[], results?: any[]}} context - Context of the call.
 * @returns {Set<string>} URLs as `URL.href` strings.
 */
export function conversationUrls(context: {
    model?: string;
    metadata?: any;
    messages?: any[];
    results?: any[];
}): Set<string>;
/**
 * The URL check a tool definition's `allowed_domains` and `blocked_domains` make.
 * @param {any} tool - Tool definition.
 * @returns {(url: URL) => boolean} True for a URL the tool may fetch.
 */
export function permit(tool: any): (url: URL) => boolean;
/**
 * Build the executor of the `web_fetch_*` server tool.
 * @param {any} options - `{ allow, maxBytes?, timeout?, maxRedirects?, maxPages?, allowPrivate? }`: the host allow-list (required; `"files.example.com"`, `"*.example.com"` or `"*"`) and the limits of `documentUrls`, plus `maxPages` for a PDF. `deps` replaces the host name lookup and protocol modules (for tests).
 * @returns {import("./servertools.mjs").ServerToolExecutor} The executor.
 * @throws {TranslatorError} `INVALID_CONFIG` for an unknown key, a missing or empty `allow`, or a limit of the wrong kind.
 */
export function webFetch(options: any): import("./servertools.mjs").ServerToolExecutor;
/** Defaults of the options other than `allow`. */
export const DEFAULTS: Readonly<{
    maxBytes: number;
    timeout: 30000;
    maxRedirects: 3;
    maxPages: 100;
    allowPrivate: false;
}>;
