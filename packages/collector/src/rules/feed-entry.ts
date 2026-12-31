import type { ItemField } from "@tsuzuri/core";

import { decodeReferences, textOfHtml } from "../html.ts";
import type { SelectorLanguage } from "./fields.ts";
import { compileXPath, XNode } from "./xpath.ts";

/** How the feed parser marks what is not a child element. */
const ATTRIBUTE_PREFIX = "@_";
const TEXT_KEY = "#text";

/**
 * An entry of a feed as a tree that XPath can be asked about: `category[2]`,
 * `media:thumbnail/@url`, `author/name`.
 *
 * Made from what the feed parser read rather than by parsing the feed again,
 * so that a rule sees the same entry the feed's own fields come from. The parser
 * groups elements by name, so the order between elements of different names is
 * not the document's. An entry of a JSON Feed has the same shape, and is asked
 * the same way: `attachments[1]/url`.
 */
export function entryTree(entry: Record<string, unknown>): XNode {
  const root = XNode.document().appendElement("entry");
  appendAll(root, entry);
  return root;
}

function appendAll(node: XNode, value: unknown): void {
  if (value === null || value === undefined) return;
  if (typeof value !== "object") {
    node.appendText(String(value));
    return;
  }
  const entries = Object.entries(value);
  for (const [key, attribute] of entries) {
    if (key.startsWith(ATTRIBUTE_PREFIX)) {
      node.setAttribute(key.slice(ATTRIBUTE_PREFIX.length), String(attribute));
    }
  }
  for (const [key, child] of entries) {
    if (key.startsWith(ATTRIBUTE_PREFIX)) continue;
    if (key === TEXT_KEY) node.appendText(String(child));
    else for (const each of [child].flat()) appendAll(node.appendElement(key), each);
  }
}

/** XPath, asked of one entry at a time. */
export const feedSelectors: SelectorLanguage<XNode> = (selector) => {
  const expression = compileXPath(selector);
  return (entry, field) => {
    const result = expression.evaluate(entry);
    const values = "nodes" in result ? result.nodes.map(textFor(field)) : [result.value];
    // The first that says something: an empty element is no answer.
    const value = values.find((text) => text.trim() !== "");
    return value === undefined ? null : read(value, field);
  };
};

/**
 * An Atom entry can have its body as elements. The parser has lost the order
 * between them and the text around them, so there is nothing to put together.
 */
const textFor = (field: ItemField) => (node: XNode) =>
  field === "content" && node.childNodes.some((child) => child.isElement) ? "" : node.text;

/** Feeds carry HTML in elements that are text to XML. */
function read(value: string, field: ItemField): string {
  if (field === "content") return value;
  return field === "summary" ? textOfHtml(value) : decodeReferences(value);
}
