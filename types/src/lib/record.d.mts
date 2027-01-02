/**
 * Copy a header map with the value of every credential header replaced. A header is a credential when its name contains `key`,
 * `token`, `secret`, `auth`, `cookie` or `password` (this covers `authorization`, `proxy-authorization`, `x-api-key`, `api-key`).
 * @param {Record<string, any> | undefined} headers - Header map.
 * @returns {Record<string, any>} Copy with lowercase names.
 */
export function redact(headers: Record<string, any> | undefined): Record<string, any>;
/**
 * Validate the `capture` option.
 * @param {any} value - Raw option.
 * @returns {boolean} True when the value is `false`/`undefined`, a non-empty directory path or a function.
 */
export function valid(value: any): boolean;
/**
 * Take a body for a record: its JSON text as it is now, so that no later change to the object shows in the record. This only reads the
 * body, and only with capture on. It never throws.
 * @param {any} config - Normalized config.
 * @param {any} body - Body of a request.
 * @param {string} [text] - The JSON text of the body when the caller already made it (what it sends): it is used as it is.
 * @returns {{text?: string, failed?: string, told?: boolean} | undefined} Nothing with capture off. Else `text`, or `failed` with the reason when JSON cannot write the body (a cycle, a BigInt, a getter or `toJSON` that throws); `start` sets `told` once it has reported that.
 */
export function take(config: any, body: any, text?: string): {
    text?: string;
    failed?: string;
    told?: boolean;
} | undefined;
/**
 * Begin the record of one exchange. With `capture` unset this returns a stand-in that does nothing.
 * @param {{config: any, state: any}} ctx - Translator `{ config, state }`.
 * @param {{client?: any, upstream?: any, sent: any, front: string, requested: string | null, headers?: Record<string, string>, log?: any, exchange?: string | null, attempt: number}} exchange - The client body and the upstream body as `take` gave them (the record holds its own copy parsed from the text, or null when there is none), the upstream request (result of `request`), front, the logger of the request, and where this attempt sits: `exchange` is the id of the first attempt of the request (omit it for the first attempt) and `attempt` the 1-based number.
 * @returns {{on: boolean, id: string, raw: (source: any, frames?: "invoke" | "converse") => any, events: (source: any) => any, reply: (status: number, headers: Record<string, string>, body: any) => void, attempt: (response: any, failover?: string) => void}} Recorder: `id` is the record id (pass it as `exchange` for the later attempts), `raw` taps the upstream stream (for a stream of Amazon event stream frames, pass which API it comes from and the record holds the decoded events as Server-Sent Events text instead of the binary frames), `events` taps the client events and writes the record when the stream ends, `reply` writes the record of a non-stream reply, `attempt` writes the record of an attempt that did not produce the reply (`failover` is the reason the request moved on to the next endpoint, absent for the final failure).
 */
export function start({ config, state }: {
    config: any;
    state: any;
}, exchange: {
    client?: any;
    upstream?: any;
    sent: any;
    front: string;
    requested: string | null;
    headers?: Record<string, string>;
    log?: any;
    exchange?: string | null;
    attempt: number;
}): {
    on: boolean;
    id: string;
    raw: (source: any, frames?: "invoke" | "converse") => any;
    events: (source: any) => any;
    reply: (status: number, headers: Record<string, string>, body: any) => void;
    attempt: (response: any, failover?: string) => void;
};
/** Most characters of a stream kept per exchange, for the raw upstream text and for the client events each. */
export const STREAM_LIMIT: 1000000;
