import { type DefaultTreeAdapterTypes, parse } from "parse5";

/**
 * Decode a fetched feed body to text.
 *
 * Feeds still ship in Shift_JIS and EUC-JP, and the declared encoding
 * disagrees with the HTTP header often enough that picking the wrong source of
 * truth produces mojibake rather than an error. The order below follows what
 * feed parsers have converged on:
 *
 *   1. a UTF-8 BOM, which overrides everything and must be stripped or the XML
 *      parser fails on the very first character
 *   2. the XML declaration or HTML meta charset inside the document
 *   3. the charset parameter on the Content-Type header
 *   4. UTF-8
 *
 * The header loses to the document because a huge number of servers send
 * "Content-Type: text/xml" with no charset (which formally means ISO-8859-1)
 * while the document itself declares the truth.
 */

const UTF8_BOM = [0xef, 0xbb, 0xbf];
const UTF16LE_BOM = [0xff, 0xfe];
const UTF16BE_BOM = [0xfe, 0xff];

/** How far into the body to look for an encoding declaration. */
const SNIFF_BYTES = 1024;

const XML_DECLARATION_ENCODING = /<\?xml[^>]*encoding\s*=\s*["']([\w-]+)["']/i;
const HTML_META_CHARSET = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i;
const CONTENT_TYPE_CHARSET = /charset\s*=\s*["']?([\w-]+)/i;

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

/**
 * The runtime accepts every WHATWG encoding label, but the type definitions
 * only enumerate a handful. Encoding names here come from the document itself,
 * so they cannot be constrained at compile time; an unrecognised one throws and
 * is handled below.
 */
type EncodingLabel = ConstructorParameters<typeof TextDecoder>[0];

function decodeWith(bytes: Uint8Array, label: string): string | null {
  try {
    // fatal:false so a few bad bytes degrade to replacement characters rather
    // than losing the whole feed.
    return new TextDecoder(label as EncodingLabel, { fatal: false }).decode(bytes);
  } catch {
    // Unknown label. Caller falls through to the next candidate.
    return null;
  }
}

export type DecodeResult = {
  text: string;
  /** Encoding actually used, for logging and for diagnosing mojibake reports. */
  encoding: string;
};

/**
 * Decode JSON, which is UTF-8 unless the server says otherwise. The document is
 * not searched for a declaration: an article in it may well contain one.
 */
export function decodeJson(input: Uint8Array, contentType: string | null): string {
  const declared = contentType ? CONTENT_TYPE_CHARSET.exec(contentType)?.[1] : undefined;
  return (
    (declared && decodeWith(input, declared.toLowerCase())) || (decodeWith(input, "utf-8") ?? "")
  );
}

export function decodeBody(input: Uint8Array, contentType?: string | null): DecodeResult {
  const head = headOf(input, SNIFF_BYTES);
  return decodeAs(input, [
    XML_DECLARATION_ENCODING.exec(head)?.[1],
    HTML_META_CHARSET.exec(head)?.[1],
    charsetOf(contentType),
  ]);
}

/** Whoever leaves the declaration further down than this has scripts before it. */
const PAGE_SNIFF_BYTES = 32 * 1024;

/**
 * The same for a page, where the header comes first: that is how browsers do
 * it, and a page that looks right in one was made with that in mind.
 */
export function decodePage(input: Uint8Array, contentType?: string | null): DecodeResult {
  const head = headOf(input, PAGE_SNIFF_BYTES);
  return decodeAs(input, [
    charsetOf(contentType),
    ...metaCharsets(head),
    XML_DECLARATION_ENCODING.exec(/^\s*<\?xml\s[^>]*>/i.exec(head)?.[0] ?? "")?.[1],
  ]);
}

/**
 * What the `<meta>`s of the page declare, in order. Parsed rather than searched for: a
 * description, a script or a comment may well talk about a charset.
 */
function metaCharsets(head: string): string[] {
  const found: string[] = [];
  const inside: DefaultTreeAdapterTypes.Node[] = [parse(head)];
  for (let node = inside.pop(); node; node = inside.pop()) {
    if ("tagName" in node && node.tagName === "meta") {
      const attributes = new Map(node.attrs.map(({ name, value }) => [name, value.trim()]));
      const declared =
        // `charset=Shift_JIS/>` has the slash in the value.
        /[\w:.-]+/.exec(attributes.get("charset") ?? "")?.[0] ||
        (attributes.get("http-equiv")?.toLowerCase() === "content-type"
          ? charsetOf(attributes.get("content"))
          : undefined);
      if (declared) found.push(declared);
    }
    if ("childNodes" in node) inside.push(...node.childNodes.toReversed());
  }
  return found;
}

/**
 * The declaration is ASCII-compatible in every encoding we care about, so
 * looking for it as latin1 is safe even when the body is not.
 */
function headOf(bytes: Uint8Array, length: number): string {
  return new TextDecoder("latin1" as EncodingLabel).decode(bytes.subarray(0, length));
}

function charsetOf(contentType: string | null | undefined): string | undefined {
  return contentType ? CONTENT_TYPE_CHARSET.exec(contentType)?.[1] : undefined;
}

/** With the first of these encodings that there is, unless a BOM says it. */
function decodeAs(bytes: Uint8Array, declared: (string | undefined)[]): DecodeResult {
  if (startsWith(bytes, UTF8_BOM)) {
    return { text: decodeWith(bytes.subarray(3), "utf-8") ?? "", encoding: "utf-8" };
  }
  if (startsWith(bytes, UTF16LE_BOM)) {
    return { text: decodeWith(bytes.subarray(2), "utf-16le") ?? "", encoding: "utf-16le" };
  }
  if (startsWith(bytes, UTF16BE_BOM)) {
    return { text: decodeWith(bytes.subarray(2), "utf-16be") ?? "", encoding: "utf-16be" };
  }

  for (const encoding of declared) {
    if (!encoding) continue;
    const label = encoding.toLowerCase();
    const decoded = decodeWith(bytes, label);
    if (decoded !== null) return { text: decoded, encoding: label };
  }
  return { text: decodeWith(bytes, "utf-8") ?? "", encoding: "utf-8" };
}
