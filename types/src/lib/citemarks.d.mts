/**
 * Read a marker at a position.
 * @param {string} text - Text.
 * @param {number} at - Index of a `[`.
 * @returns {{kind: string, length: number, id: number}} `kind` `full` for a complete marker (`length` of it and its source number `id`), `partial`
 *   when the text ends inside what could still become one, `none` otherwise (`length` and `id` are 0).
 */
export function match(text: string, at: number): {
    kind: string;
    length: number;
    id: number;
};
/**
 * Cut a text at its citation markers.
 * @param {string} text - Text of a text block.
 * @param {any[]} sources - Citations by number minus one (`sources[0]` is source 1).
 * @returns {{text: string, citations: any[]}[]} Text blocks that join to the text without its markers; the ones that cite have `citations`.
 */
export function split(text: string, sources: any[]): {
    text: string;
    citations: any[];
}[];
/**
 * A reader for the text of one streamed block.
 * @param {any[]} sources - Citations by number minus one.
 * @returns {{feed: (chunk: string) => ({text: string} | {mark: any})[], end: () => ({text: string} | {mark: any})[]}} `feed` takes the next piece of
 *   text, `end` the end of the block (it releases a held tail that never became a marker). Both return operations in order: text to send, or a
 *   citation whose marker was read.
 */
export function streamer(sources: any[]): {
    feed: (chunk: string) => ({
        text: string;
    } | {
        mark: any;
    })[];
    end: () => ({
        text: string;
    } | {
        mark: any;
    })[];
};
