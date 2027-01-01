import { extractFromJson, extractFromXml } from "@extractus/feed-extractor";
import {
  contentHash,
  defineSource,
  type FeedRule,
  type FetchedItem,
  type FetchResult,
  feedRuleSchema,
  MIN_PICTURE_SIZE,
  resolveImageUrl,
  resolveUrl,
} from "@tsuzuri/core";

import { decodeBody } from "./decode.ts";
import { parseRule } from "./rules/check.ts";
import { entryTree, feedSelectors } from "./rules/feed-entry.ts";
import { type CompiledFields, compileFields, RuleError } from "./rules/fields.ts";
import type { XNode } from "./rules/xpath.ts";

/**
 * Builtin source for RSS, Atom and JSON Feed.
 *
 * The high-level `extract(url)` helper in feed-extractor is deliberately not
 * used. It owns the HTTP call, and this pipeline needs to own it instead: for
 * conditional GET, for the content hash that catches servers which ignore
 * conditional GET, for per-host rate limiting, and for encoding detection that
 * prefers the document's own declaration over the Content-Type header.
 */

const PARSER_OPTIONS = {
  normalization: true,
  // Keep the publisher's original date string. Our own parser applies the
  // sanity guards (no far-future dates, nothing before 2000) that a plain ISO
  // conversion would silently pass through.
  useISODateFormat: false,
  // Defaults to 250 characters, which truncates article bodies mid-sentence.
  descriptionMaxLen: 0,
  // Everything in a feed is text. Read as numbers, a title of "1.10" is "1.1"
  // and a guid of "007" is "7".
  xmlParserOptions: { parseTagValue: false },
} as const;

/** Pull a string out of the several shapes feed parsers produce for one field. */
function text(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    // fast-xml-parser puts element text under "#text" when the element also
    // carries attributes, which is the common case for <guid isPermaLink>.
    if ("#text" in record) return text(record["#text"]);
    if ("name" in record) return text(record.name);
    if ("@_href" in record) return text(record["@_href"]);
  }
  return null;
}

function firstText(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = text(source[key]);
    if (value) return value;
  }
  return null;
}

/**
 * Capture fields the normalised shape drops.
 *
 * Author, full content and the raw date all live under format-specific keys
 * (dc:creator vs author, content:encoded vs content, pubDate vs updated), and
 * losing them means every item shows up as an untitled excerpt with no byline.
 */
function getExtraEntryFields(entry: Record<string, unknown>) {
  return {
    _author: firstText(entry, ["dc:creator", "author", "creator"]),
    _content: firstText(entry, ["content:encoded", "content", "description", "summary"]),
    _guid: firstText(entry, ["guid", "id"]),
    _rawDate: firstText(entry, ["pubDate", "published", "updated", "dc:date", "date"]),
    _image: imageOf(entry),
    _entry: entry,
  };
}

/** Every element of that name, whether the parser found none, one or several. */
function all(value: unknown): Record<string, unknown>[] {
  const list = Array.isArray(value) ? value : [value];
  return list.filter((entry) => entry !== null && typeof entry === "object");
}

/**
 * The picture an entry names for itself. What it merely shows in its body is
 * not looked at: the first picture there is as often a tracking pixel or a
 * share button.
 */
function imageOf(entry: Record<string, unknown>): string | null {
  // JSON Feed.
  const own = text(entry.image) ?? text(entry.banner_image);
  if (own) return own;
  // Media RSS, whose elements may sit in a group.
  const groups = [entry, ...all(entry["media:group"])];
  // A video or a sound has its picture inside it.
  const contents = groups.flatMap((group) => all(group["media:content"]));
  const media = [...groups, ...contents];
  const pictures = [
    ...media.flatMap((one) => [...all(one["media:content"]), ...all(one.enclosure)]),
    // Atom, which writes an enclosure as one of the entry's links.
    ...all(entry.link).filter((link) => link["@_rel"] === "enclosure"),
  ].filter(
    (item) => item["@_medium"] === "image" || String(item["@_type"] ?? "").startsWith("image/"),
  );
  return (
    bestOf(pictures) ??
    bestOf(media.flatMap((one) => all(one["media:thumbnail"]))) ??
    bestOf(all(entry["itunes:image"]))
  );
}

/** The widest of the pictures that say how wide they are, or else the first. */
function bestOf(pictures: Record<string, unknown>[]): string | null {
  let best: { url: string; width: number } | null = null;
  for (const picture of pictures) {
    const url = text(picture["@_url"]) ?? text(picture["@_href"]);
    // Relative to somewhere, as the address of the feed is not known here.
    const resolved = url && resolveImageUrl(url, "https://feed.invalid/");
    if (!resolved || AVATAR.test(resolved)) continue;
    const [width, height] = [size(picture["@_width"]), size(picture["@_height"])];
    if (Math.min(width ?? Infinity, height ?? Infinity) < MIN_PICTURE_SIZE) continue;
    if (best === null || (width ?? 0) > best.width) best = { url, width: width ?? 0 };
  }
  return best?.url ?? null;
}

function size(value: unknown): number | null {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isNaN(parsed) ? null : parsed;
}

/** WordPress.com lists the author's face before the pictures of the article. */
const AVATAR = /^https?:\/\/(?:[\w-]+\.)?gravatar\.com\/avatar\//i;

type Fields = CompiledFields<XNode>;

function compileRule(rule: FeedRule): Fields | null {
  return rule.fields ? compileFields(rule.fields, feedSelectors) : null;
}

function toRawItems(entries: unknown[], fields: Fields | null, fetchedAt: Date): FetchedItem[] {
  const items: FetchedItem[] = [];

  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;

    const url = text(entry.link) ?? text(entry.url);
    const item = {
      url: url ?? "",
      title: text(entry.title),
      author: (entry._author as string | null) ?? null,
      guid: (entry._guid as string | null) ?? text(entry.id),
      publishedAtRaw: (entry._rawDate as string | null) ?? text(entry.published),
      contentHtml: (entry._content as string | null) ?? null,
      summary: text(entry.description),
      imageUrl: (entry._image as string | null) ?? null,
    };
    const filled = fields
      ? fields.fill(entryTree(entry._entry as Record<string, unknown>), item, fetchedAt)
      : item;
    items.push({ ...filled, delivered: item });
  }

  return items;
}

function looksLikeJson(body: string, contentType: string | null): boolean {
  if (contentType?.includes("json")) return true;
  return body.trimStart().startsWith("{");
}

export const feedSource = defineSource({
  kind: "feed",
  id: "builtin:feed",

  checkConfig(config) {
    const rule = parseRule(feedRuleSchema, config);
    compileRule(rule);
    return rule;
  },

  async fetchItems(ctx): Promise<FetchResult> {
    let rule: FeedRule;
    let fields: Fields | null;
    try {
      rule = parseRule(feedRuleSchema, ctx.config);
      fields = compileRule(rule);
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      return { status: "failed", error: error.message, retryable: false };
    }

    const headers: Record<string, string> = {};
    if (ctx.state.etag) headers["If-None-Match"] = ctx.state.etag;
    if (ctx.state.lastModified) headers["If-Modified-Since"] = ctx.state.lastModified;

    let response: Response;
    try {
      response = await ctx.fetch(ctx.url, { headers, signal: ctx.signal });
    } catch (error) {
      return {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        retryable: true,
      };
    }

    if (response.status === 304) {
      return { status: "unchanged", reason: "not-modified" };
    }

    if (!response.ok) {
      return {
        status: "failed",
        error: `HTTP ${response.status}`,
        // 4xx other than rate limiting means the subscription itself is wrong;
        // retrying on a schedule will not fix a 404.
        retryable: response.status >= 500 || response.status === 429,
      };
    }

    const body = new Uint8Array(await response.arrayBuffer());
    const hash = contentHash(body);

    // The real change gate. A large share of servers ignore If-None-Match and
    // return 200 with a byte-identical body forever; CDNs rewrite ETags so the
    // conditional request stops matching at all.
    if (ctx.state.contentHash && ctx.state.contentHash === hash) {
      return { status: "unchanged", reason: "same-content-hash" };
    }

    const contentType = response.headers.get("content-type");
    // Where the feed really is, which is what links in it are relative to.
    const baseUrl = response.url || ctx.url;
    const { text: decoded } = decodeBody(body, contentType);

    let entries: unknown[];
    try {
      // Without a base the parser drops links that are relative.
      const options = { ...PARSER_OPTIONS, baseUrl, getExtraEntryFields };
      const feed = looksLikeJson(decoded, contentType)
        ? extractFromJson(decoded, options)
        : extractFromXml(decoded, options);
      entries = feed?.entries ?? [];
    } catch (error) {
      return {
        status: "failed",
        error: `parse failed: ${error instanceof Error ? error.message : String(error)}`,
        // A malformed document will stay malformed until the publisher fixes
        // it, but publishers do fix it, so keep polling on the normal schedule.
        retryable: true,
      };
    }

    const fetchedAt = new Date();
    let items: FetchedItem[];
    try {
      items = toRawItems(entries, fields, fetchedAt);
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      return { status: "failed", error: error.message, retryable: true };
    }
    const misfit = fields?.misfit(items, fetchedAt);
    // Kept trying like a feed that does not parse: either side may be put right.
    if (misfit) return { status: "failed", error: misfit, retryable: true };

    const openable = items.flatMap((item) => {
      const url = resolveUrl(item.url, baseUrl);
      // No URL means no identity and nothing to open. Skipping one entry beats
      // failing the whole feed.
      if (!url) return [];
      return [{ ...item, url, imageUrl: item.imageUrl && resolveImageUrl(item.imageUrl, baseUrl) }];
    });
    if (rule.fields?.url && items.length > 0 && openable.length === 0) {
      const example = items.find((item) => item.url)?.url;
      const error = `fields.url found nothing that can be opened, for example "${example?.slice(0, 80)}"`;
      return { status: "failed", error, retryable: true };
    }

    const result: FetchResult = { status: "fetched", items: openable, contentHash: hash };
    const etag = response.headers.get("etag");
    const lastModified = response.headers.get("last-modified");
    if (etag) result.etag = etag;
    if (lastModified) result.lastModified = lastModified;
    return result;
  },
});
