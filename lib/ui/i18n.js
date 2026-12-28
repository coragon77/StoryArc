/** SillyTavern's manifest loader supplies our namespaced UI translations. */
import { translate } from '/scripts/i18n.js';

const SAFE_HTML = Symbol('safeHtml');

function key(text) {
    return `storyArc.${text.replace(/\s+/g, ' ')}`;
}

function escapeLabel(text) {
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return text.replace(/[&<>"']/g, char => entities[char]);
}

function formatTemplate(strings, valueCount) {
    return strings.reduce((result, part, index) => result + part
        + (index < valueCount ? '${' + index + '}' : ''), '');
}

export function uiLabel(text) {
    return translate(text, key(text));
}

/**
 * For static text and quoted attributes in HTML. Preserve the existing
 * English markup (including entities), but treat translations as plain text.
 */
export function htmlLabel(text, fallback = text) {
    const translated = uiLabel(text);
    return translated === text ? fallback : escapeLabel(translated);
}

/** Interpolate positional values after translation, never into its key. */
export function uiFormat(strings, ...values) {
    const text = formatTemplate(strings, values.length);
    return uiLabel(text).replace(/\$\{(\d+)\}/g, (original, index) =>
        Number(index) < values.length ? String(values[index]) : original);
}

/**
 * Mark an already-escaped HTML fragment (such as `<b>3</b>` or `<q>...</q>`)
 * so `htmlFormat` inserts it verbatim instead of escaping its tags.
 */
export function safeHtml(markup) {
    return Object.freeze({ [SAFE_HTML]: true, __html: String(markup) });
}

/**
 * Translate a template and interpolate positional values safely for HTML text
 * and quoted attributes. Both the translated template text and every plain
 * value are HTML-escaped; values wrapped in `safeHtml(...)` pass through.
 */
export function htmlFormat(strings, ...values) {
    const text = formatTemplate(strings, values.length);
    return escapeLabel(uiLabel(text)).replace(/\$\{(\d+)\}/g, (original, index) => {
        const position = Number(index);
        if (position >= values.length) return original;
        const value = values[position];
        if (value && typeof value === 'object' && value[SAFE_HTML]) return value.__html;
        return escapeLabel(String(value));
    });
}
