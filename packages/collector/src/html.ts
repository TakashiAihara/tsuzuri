import type { ItemField } from "@tsuzuri/core";
import {
  type DefaultTreeAdapterTypes,
  defaultTreeAdapter,
  parse,
  parseFragment,
  serializeOuter,
} from "parse5";

import { XNode } from "./rules/xpath.ts";

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;
type HtmlText = DefaultTreeAdapterTypes.TextNode;

/** What a reader would not see as text, nor want in an article. */
const UNREADABLE: ReadonlySet<string> = new Set(["script", "style", "template", "noscript"]);

const isElement = (node: HtmlNode): node is HtmlElement => "tagName" in node;
const isText = (node: HtmlNode): node is HtmlText => node.nodeName === "#text";

/** What starts on a line of its own, and so is not one word with what is before it. */
const BLOCKS: ReadonlySet<string> = new Set(
  (
    "address article aside blockquote br dd div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 " +
    "header hr li main nav ol p pre section table td th tr ul"
  ).split(" "),
);

function collectText(node: HtmlNode, into: string[]): void {
  if (isText(node)) {
    into.push(node.value);
  } else if ("childNodes" in node && !UNREADABLE.has(node.nodeName)) {
    const apart = BLOCKS.has(node.nodeName);
    if (apart) into.push(" ");
    for (const child of node.childNodes) collectText(child, into);
    if (apart) into.push(" ");
  }
}

function textOf(node: HtmlNode): string {
  const text: string[] = [];
  collectText(node, text);
  return text.join("");
}

/** The text in a piece of HTML, without its markup. */
export function textOfHtml(html: string): string {
  return textOf(parseFragment(html));
}

/**
 * Undo escaping in what is otherwise plain text: `O&#39;Neil`. Only references
 * that end in a semicolon, because `?a=1&copy=2` is a URL and not a copyright
 * sign, and nothing else, because `List<T>` is a title and not a tag.
 */
export function decodeReferences(text: string): string {
  return text.replace(/&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gi, (reference) =>
    textOfHtml(reference),
  );
}

/**
 * A value from a format that carries text, and in practice carries HTML as
 * well: RSS elements, the JSON of a blog.
 */
export function textFromMarkup(value: string, field: ItemField): string {
  if (field === "content") return value;
  return field === "summary" ? textOfHtml(value) : decodeReferences(value);
}

export type HtmlPage = {
  /** The document, for XPath. Every node knows the HTML node it stands for. */
  tree: XNode<HtmlNode>;
  /** What relative addresses on the page are relative to. */
  baseUrl: string;
  title: string | null;
};

/**
 * Read a page the way a browser does, so that a path copied from one fits:
 * with the `tbody` nobody wrote, and with tags closed where they have to be.
 */
export function parsePage(html: string, url: string): HtmlPage {
  const document = parse(html);
  limitDepth(document);
  const tree = XNode.document<HtmlNode>(document);
  let base: string | null = null;
  let title: string | null = null;

  // A node with all that is in it before the next: the tree counts them, and
  // XPath goes by that for which comes first.
  const append = (parent: XNode<HtmlNode>, children: HtmlNode[]): void => {
    for (const child of children) {
      if (isText(child)) {
        parent.appendText(child.value, child);
      } else if (isElement(child)) {
        const element = parent.appendElement(child.tagName, child);
        for (const { name, value } of child.attrs) element.setAttribute(name, value);
        if (child.tagName === "base")
          base ??= child.attrs.find(({ name }) => name === "href")?.value ?? null;
        // The first is the page's; a drawing in the page can have its own.
        if (child.tagName === "title") title ??= textOf(child).trim() || null;
        append(element, child.childNodes);
      }
    }
  };
  append(tree, document.childNodes);
  return { tree, baseUrl: absolute(base ?? "", url) ?? url, title };
}

/** As deep as browsers go. Everything here and in XPath may then recurse. */
const MAX_DEPTH = 512;

/** What is nested deeper is put side by side, which is what browsers do with it. */
function limitDepth(document: DefaultTreeAdapterTypes.Document): void {
  const inside = (node: HtmlNode) => ("childNodes" in node ? node.childNodes : []);
  let level: HtmlNode[] = [document];
  for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth += 1) {
    level = level.flatMap(inside);
  }
  for (const node of level) {
    if (!isElement(node)) continue;
    const flat: HtmlElement["childNodes"] = [];
    const waiting = node.childNodes.toReversed();
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      flat.push(next);
      if (!isElement(next)) continue;
      for (const child of next.childNodes.toReversed()) waiting.push(child);
      next.childNodes = [];
    }
    node.childNodes = flat;
  }
}

function attribute(element: HtmlElement, name: string): string | null {
  return element.attrs.find((attr) => attr.name === name)?.value.trim() || null;
}

function absolute(address: string, base: string): string | null {
  try {
    return new URL(address, base).toString();
  } catch {
    return null;
  }
}

/** A picture written out in the page, which is what placeholders are. */
function isInline(address: string | null): boolean {
  return address !== null && /^data:/i.test(address);
}

/** Where scripts that load pictures late keep the address until then. */
const LAZY_ATTRIBUTES = ["data-src", "data-original", "data-lazy-src", "data-lazy"];

/**
 * The address of the picture an `img` shows once the page has settled.
 *
 * Many pages put a placeholder in `src` and the picture in an attribute that a
 * script reads. No script runs here, so the placeholder is all there would be.
 */
function imageAddress(img: HtmlElement): string | null {
  const src = attribute(img, "src");
  return (
    lateAddress(img) ??
    firstOfSet(attribute(img, "data-srcset")) ??
    (isInline(src) ? null : src) ??
    firstOfSet(attribute(img, "srcset"))
  );
}

function lateAddress(element: HtmlElement): string | null {
  for (const name of LAZY_ATTRIBUTES) {
    const value = attribute(element, name);
    // `data-lazy="true"` only says that there is something to load late.
    if (value && /[/.]/.test(value) && !isInline(value)) return value;
  }
  return null;
}

/** `a.png 1x, b.png 2x` as its addresses and what is said of each. */
function parseSet(set: string): { address: string; size: string }[] {
  // An address may have commas in it, as those of image services do, and ends at
  // a space. With a comma before that space, nothing is said of it.
  const candidate = /([^\s,]\S*?)(?:(?<!,),+(?=\s|$)|\s+([^,]*)(?:,|$)|$)/g;
  return [...set.matchAll(candidate)].map(([, address = "", size = ""]) => ({
    address,
    size: size.trim(),
  }));
}

function firstOfSet(set: string | null): string | null {
  if (set === null) return null;
  return parseSet(set).find(({ address }) => !isInline(address))?.address ?? null;
}

function findImage(node: HtmlNode): string | null {
  if (isElement(node) && node.tagName === "img") return imageAddress(node);
  if (!("childNodes" in node)) return null;
  for (const child of node.childNodes) {
    const found = findImage(child);
    if (found) return found;
  }
  return null;
}

/**
 * What a selected node means for a field.
 *
 * Mostly its text. But whoever selects a link, a picture or a `time` for the
 * field that is about one means where it goes, what it shows or when it is.
 */
export function meaningOf(
  node: XNode<HtmlNode>,
  purpose: "url" | "image" | "date" | "text",
): string {
  const element = node.origin;
  // An attribute, which is what it says.
  if (element === null) return node.text;
  if (!isElement(element)) {
    return purpose === "url" || purpose === "image" ? writtenAddress(node.text) : node.text;
  }
  if (purpose === "url") return attribute(element, "href") ?? writtenAddress(textOf(element));
  if (purpose === "image") return findImage(element) ?? writtenAddress(textOf(element));
  if (purpose === "date") return attribute(element, "datetime") ?? textOf(element);
  return textOf(element);
}

/** An address that is there to be read. Any other text is no address, but a slip. */
function writtenAddress(written: string): string {
  const text = written.trim();
  return /^(?:https?:\/)?\/\S+$/i.test(text) ? text : "";
}

const ADDRESS_ATTRIBUTES: ReadonlySet<string> = new Set(["href", "src", "poster"]);

/**
 * A selected node as HTML that still works away from its page: addresses are
 * absolute, late pictures are in place, and what only the page itself could use
 * is gone. That is tidying and not a safety measure; whoever displays an
 * article has to sanitise it, wherever it came from.
 */
export function htmlOf(node: XNode<HtmlNode>, baseUrl: string): string {
  const { origin } = node;
  if (origin !== null && isElement(origin)) {
    const copy = tidyCopy(origin, baseUrl);
    return copy ? serializeOuter(copy) : "";
  }
  return escapeText(node.text);
}

/** A selected node as it is on the page, untouched. */
export function outerHtml(node: XNode<HtmlNode>): string {
  const { origin } = node;
  return origin !== null && isElement(origin) ? serializeOuter(origin) : node.text;
}

/** Text as HTML that shows it. */
export function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** What a page may show late. */
const EMBEDDED: ReadonlySet<string> = new Set(["img", "iframe", "video", "audio", "source"]);

function tidyCopy(node: HtmlElement, baseUrl: string): HtmlElement | null {
  if (UNREADABLE.has(node.tagName)) return null;
  const lateSet = parseSet(attribute(node, "data-srcset") ?? "").filter(
    ({ address }) => !isInline(address),
  );
  const attrs = node.attrs
    .filter(
      ({ name }) =>
        !name.startsWith("on") &&
        !LAZY_ATTRIBUTES.includes(name) &&
        name !== "data-srcset" &&
        !(name === "srcset" && lateSet.length > 0),
    )
    .map((attr) => {
      if (ADDRESS_ATTRIBUTES.has(attr.name) && !attr.value.startsWith("#")) {
        return { ...attr, value: absolute(attr.value.trim(), baseUrl) ?? attr.value };
      }
      if (attr.name === "srcset")
        return { ...attr, value: writeSet(parseSet(attr.value), baseUrl) };
      return attr;
    });
  if (lateSet.length > 0) attrs.push({ name: "srcset", value: writeSet(lateSet, baseUrl) });
  if (EMBEDDED.has(node.tagName)) {
    const address = node.tagName === "img" ? imageAddress(node) : lateAddress(node);
    const src = address === null ? null : absolute(address, baseUrl);
    if (src !== null) {
      const at = attrs.findIndex((attr) => attr.name === "src");
      if (at < 0) attrs.push({ name: "src", value: src });
      else attrs[at] = { name: "src", value: src };
      // Browsers take `srcset` first, and would show the placeholder in it.
      const setAt = attrs.findIndex((attr) => attr.name === "srcset");
      const set = parseSet(attrs[setAt]?.value ?? "").filter(({ address }) => !isInline(address));
      if (set.length > 0) attrs[setAt] = { name: "srcset", value: writeSet(set, baseUrl) };
      else if (setAt >= 0) attrs.splice(setAt, 1);
    }
  }
  const copy = defaultTreeAdapter.createElement(node.tagName, node.namespaceURI, attrs);
  for (const child of node.childNodes) {
    if (isText(child)) defaultTreeAdapter.insertText(copy, child.value);
    else if (isElement(child)) {
      const tidy = tidyCopy(child, baseUrl);
      if (tidy) defaultTreeAdapter.appendChild(copy, tidy);
    }
  }
  return copy;
}

/** `a.png 1x, b.png 2x` again, with each address made absolute. */
function writeSet(set: ReturnType<typeof parseSet>, baseUrl: string): string {
  return set
    .map(({ address, size }) => `${absolute(address, baseUrl) ?? address} ${size}`.trim())
    .join(", ");
}
