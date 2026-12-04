// R17 (2026-12-04): allowlist HTML sanitizer for announcement bodies written with the simple editor.
// Everything not on the list is removed: other tags (their text is kept), all attributes except a safe link
// address, and the whole content of script / style / iframe and similar elements. Text is re-escaped, so the
// output can be placed into the page as HTML. Runs on save and again on read.

const ALLOWED = new Set(["p", "div", "br", "strong", "b", "em", "i", "u", "s", "h3", "h4", "ul", "ol", "li", "a", "blockquote"]);
const VOID = new Set(["br"]);
// a paragraph cannot contain these; like a browser, an open <p> is closed first (editors often write <p><ul>…)
const BLOCK = new Set(["p", "div", "h3", "h4", "ul", "ol", "blockquote"]);
const DROP_CONTENT = new Set([
  "script", "style", "iframe", "object", "embed", "template", "noscript", "textarea", "select", "option",
  "svg", "math", "head", "title", "frame", "frameset", "applet", "xmp", "noembed", "noframes", "plaintext",
]);
const MAX_DEPTH = 20;

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

/** Decodes the common named entities and numeric character references. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    }
    const named = NAMED[ref.toLowerCase()];
    return named ?? whole;
  });
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Only http, https and mailto links are kept. Control characters and spaces cannot hide another scheme. */
export function safeHref(raw: string): string | null {
  const value = decodeEntities(raw).replace(/[\u0000- \u007f-\u009f]/g, "");
  if (!/^(https?:\/\/|mailto:)/i.test(value)) return null;
  if (value.length > 500) return null;
  return value;
}

function hrefOf(attributes: string): string | null {
  const match = attributes.match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
  if (!match) return null;
  return safeHref(match[1] ?? match[2] ?? match[3] ?? "");
}

const TOKEN = /<!--[\s\S]*?(?:-->|$)|<![^>]*>?|<\?[^>]*>?|<\/?[A-Za-z][^>]*>?|<|[^<]+/g;
const TAG = /^<(\/?)([A-Za-z][A-Za-z0-9]*)([\s\S]*?)\/?>?$/;

/** Returns safe HTML that keeps only the allowed formatting. */
export function sanitizeHtml(input: string): string {
  const out: string[] = [];
  const open: string[] = [];
  let dropping: string | null = null;
  for (const token of input.match(TOKEN) ?? []) {
    if (token.startsWith("<!") || token.startsWith("<?")) continue; // comments, doctype, processing instructions
    const tag = token.length > 1 && token[0] === "<" ? token.match(TAG) : null;
    if (!tag) {
      if (!dropping) out.push(escapeHtml(decodeEntities(token)));
      continue;
    }
    const closing = tag[1] === "/";
    const name = tag[2].toLowerCase();
    if (dropping) {
      if (closing && name === dropping) dropping = null;
      continue;
    }
    if (DROP_CONTENT.has(name)) {
      if (!closing && !token.endsWith("/>")) dropping = name;
      continue;
    }
    if (!ALLOWED.has(name)) continue;
    if (VOID.has(name)) {
      if (!closing) out.push("<br>");
      continue;
    }
    if (closing) {
      const at = open.lastIndexOf(name);
      if (at < 0) continue;
      while (open.length > at) out.push("</" + open.pop() + ">");
      continue;
    }
    if (BLOCK.has(name)) {
      const para = open.lastIndexOf("p");
      if (para >= 0) while (open.length > para) out.push("</" + open.pop() + ">");
    }
    if (open.length >= MAX_DEPTH) continue;
    if (name === "a") {
      const href = hrefOf(tag[3]);
      if (!href) continue; // a link without a safe address becomes plain text
      out.push('<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer nofollow">');
    } else {
      out.push("<" + name + ">");
    }
    open.push(name);
  }
  while (open.length) out.push("</" + open.pop() + ">");
  return out.join("").replace(/<p><\/p>/g, "");
}

/** Visible text of sanitized HTML (used for the "not empty" and length checks). */
export function htmlText(html: string): string {
  return decodeEntities(html.replace(/<br>/g, "\n").replace(/<[^>]*>/g, " ")).replace(/ /g, " ").replace(/[ \t]+/g, " ").trim();
}

/** Announcements saved before R17 were plain text: escape it and keep the line breaks. */
export function textToHtml(text: string): string {
  return escapeHtml(text).replace(/\r?\n/g, "<br>");
}
