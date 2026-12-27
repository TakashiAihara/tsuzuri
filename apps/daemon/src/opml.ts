import { normalizeLabels, type OpmlOutline, type Subscription } from "@tsuzuri/core";
import { XMLParser } from "fast-xml-parser";

/**
 * Extract subscriptions from an OPML export.
 *
 * Folders become labels. Outlines nest arbitrarily, and a feed gets the name of
 * every folder above it, so what was under "Tech" is still found under "Tech"
 * when it sat in "Tech / Languages". A feed listed in several places is one
 * subscription with the labels of all of them. Names and the site link come
 * from the first place that has them.
 */
export function parseOpml(xml: string): OpmlOutline[] {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    // Numeric references (&#39;) too, which exporters write and the parser
    // leaves as they are otherwise.
    htmlEntities: true,
    // Without this a body with one outline parses to an object and a body with
    // two parses to an array, and the walker has to handle both everywhere.
    isArray: (name) => name === "outline",
  });

  const parsed = parser.parse(xml) as Record<string, unknown>;
  const body = (parsed.opml as Record<string, unknown> | undefined)?.body;
  if (!body || typeof body !== "object") return [];

  const found = new Map<string, OpmlOutline>();

  walk((body as Record<string, unknown>).outline, [], (outline, folders) => {
    const xmlUrl = text(outline["@_xmlUrl"]);
    if (xmlUrl === null) return;
    // `text` is required, so exporters repeat the URL when there is no title.
    const title = nameOf(outline, xmlUrl);
    const htmlUrl = text(outline["@_htmlUrl"]);
    const known = found.get(xmlUrl);
    found.set(xmlUrl, {
      title: known?.title ?? title,
      xmlUrl,
      htmlUrl: known?.htmlUrl ?? htmlUrl,
      labels: normalizeLabels([...(known?.labels ?? []), ...folders]),
    });
  });

  return [...found.values()];
}

type Outline = Record<string, unknown>;

function walk(
  node: unknown,
  folders: string[],
  visit: (outline: Outline, folders: string[]) => void,
): void {
  if (!Array.isArray(node)) return;
  for (const child of node) {
    if (!child || typeof child !== "object") continue;
    const outline = child as Outline;
    visit(outline, folders);
    // An outline with a feed URL is a feed, not a folder, even if something is
    // nested in it.
    const folder = text(outline["@_xmlUrl"]) === null ? nameOf(outline) : null;
    walk(outline.outline, folder === null ? folders : [...folders, folder], visit);
  }
}

/** The outline's name; `not` is a value that does not count as one. */
function nameOf(outline: Outline, not: string | null = null): string | null {
  const names = [text(outline["@_title"]), text(outline["@_text"])];
  return names.find((name) => name !== null && name !== not) ?? null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Kinds whose URL is a feed document, which is all an OPML outline can name. */
const FEED_KINDS: ReadonlySet<string> = new Set(["feed", "external"]);

/**
 * The subscriptions as an OPML file: one folder per label, a feed repeated in
 * each of its labels, and feeds without one at the top level.
 *
 * What other readers cannot be told is left out: OPML has no word for a
 * subscription that is turned off or for which service generates a feed, and a
 * subscription that is not a feed has no URL they could fetch.
 */
export function renderOpml(subscriptions: Subscription[]): string {
  const feeds = subscriptions.filter((subscription) => FEED_KINDS.has(subscription.kind));
  const byLabel = new Map<string, Subscription[]>();
  for (const feed of feeds) {
    for (const label of feed.labels) {
      byLabel.set(label, [...(byLabel.get(label) ?? []), feed]);
    }
  }

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<opml version="2.0">',
    "  <head><title>tsuzuri subscriptions</title></head>",
    "  <body>",
  ];
  for (const label of normalizeLabels(byLabel.keys())) {
    lines.push(`    <outline text="${attribute(label)}" title="${attribute(label)}">`);
    for (const feed of byLabel.get(label) ?? []) lines.push(`      ${renderFeed(feed)}`);
    lines.push("    </outline>");
  }
  for (const feed of feeds) {
    if (feed.labels.length === 0) lines.push(`    ${renderFeed(feed)}`);
  }
  lines.push("  </body>", "</opml>", "");
  return lines.join("\n");
}

function renderFeed(feed: Subscription): string {
  const name = attribute(feed.title ?? feed.url);
  const site = feed.siteUrl === null ? "" : ` htmlUrl="${attribute(feed.siteUrl)}"`;
  return `<outline type="rss" text="${name}" title="${name}" xmlUrl="${attribute(feed.url)}"${site}/>`;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

function attribute(value: string): string {
  return (
    value
      .toWellFormed()
      // Characters XML 1.0 cannot hold in any form; one of them would make the
      // whole file unreadable.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is being removed
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
      .replace(/[&<>"]/g, (character) => ESCAPES[character] as string)
      .replace(/[\t\n\r]/g, " ")
  );
}
