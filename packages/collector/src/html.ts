import { type DefaultTreeAdapterTypes, parseFragment } from "parse5";

type HtmlNode = DefaultTreeAdapterTypes.Node;

/** What a reader would not see as text. */
const UNREADABLE: ReadonlySet<string> = new Set(["script", "style", "template", "noscript"]);

function collectText(node: HtmlNode, into: string[]): void {
  if (node.nodeName === "#text") {
    into.push((node as DefaultTreeAdapterTypes.TextNode).value);
  } else if ("childNodes" in node && !UNREADABLE.has(node.nodeName)) {
    for (const child of node.childNodes) collectText(child, into);
  }
}

/** The text in a piece of HTML, without its markup. */
export function textOfHtml(html: string): string {
  const text: string[] = [];
  collectText(parseFragment(html), text);
  return text.join("");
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
