/**
 * Safe WhatsApp-style formatting for previews rendered with dangerouslySetInnerHTML (Phase A-9, I-12).
 *
 * Template text is stored and shown to every staff user, so it must never be able to inject HTML or
 * script. Everything is HTML-escaped FIRST; only then are our own fixed tags added for
 * *bold*, _italic_, ~strike~, ```mono``` and line breaks.
 */

const HTML_ESCAPES: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
    '`': '&#96;',
};

export const escapeHtml = (text: string): string => String(text).replace(/[&<>"'`]/g, (ch) => HTML_ESCAPES[ch]);

/** Escaped text with WhatsApp markup turned into a fixed set of tags. */
export const formatWhatsAppHtml = (text: string): string => {
    // Code spans first (on the raw text) so their content is not bold/italic-formatted
    const codeSpans: string[] = [];
    const withPlaceholders = String(text).replace(/\u0000/g, '').replace(/```([\s\S]*?)```/g, (_m, code: string) => {
        codeSpans.push(code);
        return `\u0000${codeSpans.length - 1}\u0000`;
    });

    let html = escapeHtml(withPlaceholders)
        .replace(/\*([^*\n]+?)\*/g, '<strong>$1</strong>')
        .replace(/(^|[^\w])_([^_\n]+?)_(?=[^\w]|$)/g, '$1<em>$2</em>')
        .replace(/~([^~\n]+?)~/g, '<del>$1</del>')
        .replace(/\n/g, '<br />');

    html = html.replace(/\u0000(\d+)\u0000/g, (_m, i: string) =>
        `<code class="bg-black/10 px-1 py-0.5 rounded text-sm font-mono">${escapeHtml(codeSpans[Number(i)]).replace(/\n/g, '<br />')}</code>`
    );
    return html;
};
