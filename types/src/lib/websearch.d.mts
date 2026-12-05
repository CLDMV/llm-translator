/**
 * Encode a snippet as the opaque `encrypted_content` of a result. It is only base64 JSON: the translator reads it back when the client
 * replays the history, so the upstream model sees the result text again.
 * @param {string | undefined} snippet - Result snippet.
 * @returns {string} Opaque string.
 */
export function seal(snippet: string | undefined): string;
/**
 * The snippet inside an `encrypted_content` string.
 * @param {any} value - `encrypted_content` of a result (possibly from another server, so not necessarily readable).
 * @returns {string} Snippet, or an empty string when the value is not one this module wrote.
 */
export function unseal(value: any): string;
/**
 * The opaque `encrypted_index` of a citation: the base64url JSON of the result's URL. Like `encrypted_content` it is not encrypted; it only
 * identifies the result the cited text came from.
 * @param {string} url - Result URL.
 * @returns {string} Opaque string.
 */
export function locate(url: string): string;
/**
 * The `web_search_*` executor for the server tool runner.
 * @param {object} options - Options.
 * @param {{name?: string, search: Function}} options.provider - Search provider adapter.
 * @param {number} [options.count] - Results returned to the model (default 5).
 * @param {number} [options.maxQueryLength] - Longest query, in characters (default 400); a longer one is answered with `query_too_long`.
 * @param {RegExp | string} [options.type] - Tool types served (default `/^web_search_/`).
 * @returns {import("./servertools.mjs").ServerToolExecutor} The executor.
 * @throws {TranslatorError} `INVALID_CONFIG` for a provider with no `search` function, or a `count` / `maxQueryLength` that is not a positive whole number.
 */
export function webSearch({ provider, count, maxQueryLength, type }?: {
    provider: {
        name?: string;
        search: Function;
    };
    count?: number;
    maxQueryLength?: number;
    type?: RegExp | string;
}): import("./servertools.mjs").ServerToolExecutor;
/**
 * The SearXNG search provider adapter (self-hostable; the instance must allow the JSON format: `search.formats` includes `json`).
 * @param {object} options - Options.
 * @param {string} options.url - Base URL of the instance (`https://searx.example.com`); `/search?format=json&q=...` is requested.
 * @param {Record<string, string>} [options.headers] - Extra request headers (an API key header or an `Authorization` header for a gateway in front).
 * @param {string | ((userLocation: any) => string | undefined)} [options.language] - The `language` parameter, or a function of the tool's `user_location`.
 * @param {string} [options.categories] - The `categories` parameter (comma separated).
 * @param {string} [options.engines] - The `engines` parameter (comma separated).
 * @param {0 | 1 | 2} [options.safesearch] - The `safesearch` parameter.
 * @param {number} [options.timeout] - Request time limit in ms (default 15000).
 * @param {Function} [options.fetch] - `fetch`-compatible function (default `globalThis.fetch`).
 * @returns {{name: string, search: Function}} The adapter.
 * @throws {TranslatorError} `INVALID_CONFIG` for a missing `url` or a `timeout` that is not a positive whole number.
 */
export function searxng({ url, headers, language, categories, engines, safesearch, timeout, fetch }?: {
    url: string;
    headers?: Record<string, string>;
    language?: string | ((userLocation: any) => string | undefined);
    categories?: string;
    engines?: string;
    safesearch?: 0 | 1 | 2;
    timeout?: number;
    fetch?: Function;
}): {
    name: string;
    search: Function;
};
