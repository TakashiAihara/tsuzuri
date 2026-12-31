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

function collectText(node: HtmlNode, into: string[]): void {
  if (isText(node)) {
    into.push(node.value);
  } else if ("childNodes" in node && !UNREADABLE.has(node.nodeName)) {
    for (const child of node.childNodes) collectText(child, into);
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
  const tree = XNode.document<HtmlNode>(document);
  let base: string | null = null;
  let title: string | null = null;

  // Not recursive: how deep a page is nested is up to the page.
  const waiting: [XNode<HtmlNode>, HtmlNode[]][] = [[tree, document.childNodes]];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    const [parent, children] = next;
    const below: typeof waiting = [];
    for (const child of children) {
      if (isText(child)) {
        parent.appendText(child.value, child);
      } else if (isElement(child)) {
        const element = parent.appendElement(child.tagName, child);
        for (const { name, value } of child.attrs) element.setAttribute(name, value);
        if (child.tagName === "base") base ??= attribute(child, "href");
        // The first is the page's; a drawing in the page can have its own.
        if (child.tagName === "title") title ??= textOf(child).trim() || null;
        below.push([element, child.childNodes]);
      }
    }
    // Last in, first out: the first child is looked into first.
    waiting.push(...below.reverse());
  }
  return { tree, baseUrl: absolute(base ?? "", url) ?? url, title };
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

/** Where scripts that load pictures late keep the address until then. */
const LAZY_ATTRIBUTES = ["data-src", "data-original", "data-lazy-src", "data-lazy"];

/**
 * The address of the picture an `img` shows once the page has settled.
 *
 * Many pages put a placeholder in `src` and the picture in an attribute that a
 * script reads. No script runs here, so the placeholder is all there would be.
 */
function imageAddress(img: HtmlElement): string | null {
  for (const name of LAZY_ATTRIBUTES) {
    const lazy = attribute(img, name);
    if (lazy) return lazy;
  }
  const src = attribute(img, "src");
  if (src && !src.startsWith("data:")) return src;
  const set = attribute(img, "data-srcset") ?? attribute(img, "srcset");
  return set ? (/^[^\s,]\S*[^\s,]|^\S/.exec(set)?.[0] ?? null) : null;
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
  if (element === null || !isElement(element)) return node.text;
  if (purpose === "url") return attribute(element, "href") ?? "";
  if (purpose === "image") return findImage(element) ?? "";
  if (purpose === "date") return attribute(element, "datetime") ?? textOf(element);
  return textOf(element);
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

function tidyCopy(node: HtmlElement, baseUrl: string): HtmlElement | null {
  if (UNREADABLE.has(node.tagName)) return null;
  const attrs = node.attrs
    .filter(({ name }) => !name.startsWith("on") && !LAZY_ATTRIBUTES.includes(name))
    .map((attr) => {
      if (ADDRESS_ATTRIBUTES.has(attr.name) && !attr.value.startsWith("#")) {
        return { ...attr, value: absolute(attr.value.trim(), baseUrl) ?? attr.value };
      }
      if (attr.name === "srcset") return { ...attr, value: absoluteSet(attr.value, baseUrl) };
      return attr;
    });
  if (node.tagName === "img") {
    const address = imageAddress(node);
    const src = address === null ? null : absolute(address, baseUrl);
    if (src !== null) {
      const at = attrs.findIndex((attr) => attr.name === "src");
      if (at < 0) attrs.push({ name: "src", value: src });
      else attrs[at] = { name: "src", value: src };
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

/** `a.png 1x, b.png 2x` with each address made absolute. */
function absoluteSet(set: string, baseUrl: string): string {
  return set
    .split(/,\s+/)
    .map((candidate) => {
      const [address = "", ...size] = candidate.trim().split(/\s+/);
      return [absolute(address, baseUrl) ?? address, ...size].join(" ");
    })
    .join(", ");
}
