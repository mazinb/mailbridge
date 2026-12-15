/**
 * Minimal allowlist HTML sanitizer for rendering untrusted email HTML in a sandboxed iframe.
 * No dependencies, no DOM: tokenizes tags with a regex and rebuilds the document from an
 * allowlist of tags/attributes and safe URL schemes. Unknown markup is escaped, not dropped.
 */

const ALLOWED_TAGS = new Set([
  "a", "abbr", "b", "blockquote", "br", "caption", "center", "code", "col", "colgroup", "dd", "del", "div", "dl", "dt",
  "em", "figure", "figcaption", "font", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins", "li", "mark", "ol",
  "p", "pre", "q", "s", "small", "span", "strike", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead",
  "tr", "u", "ul",
]);

/** Attributes allowed on any element; href/src get URL scheme checks. */
const GLOBAL_ATTRS = new Set(["alt", "dir", "lang", "title", "width", "height", "align", "valign", "border", "cellpadding", "cellspacing", "bgcolor", "colspan", "rowspan"]);
const URL_ATTRS = new Set(["href", "src"]);

/** Blocks whose raw content is kept as text (tags removed) — scripts/styles never survive as markup. */
const TEXT_BLOCKED = new Set(["script", "style", "head", "title", "iframe", "object", "embed", "form", "meta", "link", "base", "frame", "frameset", "svg", "math"]);

const TAG_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:"[^"]*"|'[^']*'|[^>"'])*\/?>|[^<]+/g;

function safeUrl(raw: string): string | null {
  const url = raw.trim().replace(/[\r\n\t]/g, "");
  if (!url) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (!scheme) return url; // relative URL: fine
  const s = scheme[1]?.toLowerCase() ?? "";
  return s === "http" || s === "https" || s === "mailto" ? url : null;
}

function escapeText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeText(s).replace(/"/g, "&quot;");
}

export interface SanitizeOptions {
  /** Rewrite relative link/src targets against this base (e.g. the /ui proxy path). */
  baseUrl?: string;
}

/** Sanitize an HTML fragment for sandboxed-iframe display. */
export function sanitizeHtml(html: string, opts: SanitizeOptions = {}): string {
  const out: string[] = [];
  const stack: string[] = [];
  for (const token of html.match(TAG_RE) ?? []) {
    if (!token.startsWith("<")) {
      out.push(escapeText(token));
      continue;
    }
    if (token.startsWith("<!--") || token.startsWith("<!") || token.startsWith("<!["))
    {
      continue; // comments, doctypes, cdata: dropped
    }
    const closing = token.startsWith("</");
    const selfClosing = /\/>$/.test(token) || /^(br|hr|img|col)\b/i.test(token);
    const nameMatch = /^<\/?([a-zA-Z][a-zA-Z0-9:-]*)/.exec(token);
    if (!nameMatch) {
      out.push(escapeText(token));
      continue;
    }
    const name = nameMatch[1]!.toLowerCase();
    if (TEXT_BLOCKED.has(name)) {
      // Emit nothing for blocked containers; their text content flows through as escaped text.
      continue;
    }
    if (!ALLOWED_TAGS.has(name)) {
      continue;
    }
    if (closing) {
      const idx = stack.lastIndexOf(name);
      if (idx >= 0) {
        while (stack.length > idx) out.push(`</${stack.pop()!}>`);
      }
      continue;
    }
    const attrs: string[] = [];
    const attrRe = /([a-zA-Z-]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    const inner = token.replace(/^<[a-zA-Z][a-zA-Z0-9:-]*/, "").replace(/\/?>$/, "");
    for (const m of inner.matchAll(attrRe)) {
      const attr = m[1]!.toLowerCase();
      const value = m[3] ?? m[4] ?? m[5] ?? "";
      if (!GLOBAL_ATTRS.has(attr) && !URL_ATTRS.has(attr)) continue;
      if (URL_ATTRS.has(attr)) {
        let url = safeUrl(value);
        if (url == null) continue;
        if (opts.baseUrl && !/^[a-z]+:|^\/|^#/i.test(url)) url = opts.baseUrl + url;
        attrs.push(`${attr}="${escapeAttr(url)}"`);
      } else {
        attrs.push(`${attr}="${escapeAttr(value)}"`);
      }
    }
    const attrStr = attrs.length ? " " + attrs.join(" ") : "";
    if (selfClosing && (name === "br" || name === "hr" || name === "img" || name === "col")) {
      out.push(`<${name}${attrStr}>`);
    } else {
      out.push(`<${name}${attrStr}>`);
      if (!selfClosing) stack.push(name);
    }
  }
  while (stack.length) out.push(`</${stack.pop()!}>`);
  return out.join("");
}

/** Wrap sanitized body HTML in a minimal standalone document for the iframe. */
export function sandboxedDocument(sanitized: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><base target="_blank"></head><body>${sanitized}</body></html>`;
}
