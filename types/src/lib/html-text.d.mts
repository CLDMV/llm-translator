/**
 * Decode the character references of a text.
 * @param {string} text - Text with `&amp;`, `&#38;` or `&#x26;` forms.
 * @returns {string} Text with them replaced; a reference that is not known stays as written.
 */
export function decode(text: string): string;
/**
 * The text of an HTML document and its title.
 * @param {string} html - Markup.
 * @returns {{text: string, title: string | null}} Readable text, and the `<title>` (null when there is none or it is empty).
 */
export function htmlToText(html: string): {
    text: string;
    title: string | null;
};
