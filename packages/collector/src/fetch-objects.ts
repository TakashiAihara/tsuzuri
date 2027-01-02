import { contentHash, type FetchResult, type S3Fetch, type SourceContext } from "@tsuzuri/core";

import { type FetchedDocument, fetchDocument } from "./fetch-document.ts";
import { readBody } from "./read-body.ts";
import { encodeStrictly } from "./s3-signature.ts";

/** What a fetch got, which can be several documents. Together they are one list of articles. */
export type FetchedDocuments = {
  status: "fetched";
  documents: FetchedDocument[];
  validators: FetchedDocument["validators"];
};
type NothingFetched = Exclude<FetchResult, { status: "fetched" }>;

/** An object as a listing has it. */
type ListedObject = { key: string; changedAt: string; etag: string; size: number };

/** Beyond this the address is too wide. */
const MAX_PAGES = 20;
/** The protocol's own limits. */
const MAX_PAGE_OBJECTS = 1000;
const MAX_KEY_LENGTH = 1024;
const MAX_LISTING_BYTES = 10_000_000;

const NOTHING_KNOWN = { etag: null, lastModified: null, contentHash: null };

const failed = (error: string, retryable: boolean): NothingFetched => ({
  status: "failed",
  error,
  retryable,
});

/**
 * Fetch from a bucket: the object the subscription's URL names, or, where it
 * has a `*`, the last changed ones of those it fits.
 */
export async function fetchObjects(
  ctx: SourceContext,
  rule: S3Fetch,
  { maxBytes, allowEmpty }: { maxBytes: number; allowEmpty: boolean },
): Promise<FetchedDocuments | NothingFetched> {
  const address = parseAddress(ctx.url);
  if ("error" in address) return failed(address.error, false);
  const { bucketUrl, pieces } = address;
  const { accessKeyId, secretAccessKey, region } = rule;
  const init = {
    // It is asked with a key, or is there to be asked. robots.txt is for sites.
    robots: false,
    ...(accessKeyId && secretAccessKey
      ? { additions: { signature: { accessKeyId, secretAccessKey, region } } }
      : {}),
    explain: readErrorCode,
  };
  // Only the first waits for its turn. A bucket is made for many requests, and a
  // hundred of them a second apart would hold up every other subscription.
  let inTurn = true;
  const get = (url: string, limit: number, state = NOTHING_KNOWN as SourceContext["state"]) => {
    const answer = fetchDocument({ ...ctx, url, state }, { ...init, inTurn, maxBytes: limit });
    inTurn = false;
    return answer;
  };
  const urlOf = (key: string) => `${bucketUrl}/${key.split("/").map(encodeStrictly).join("/")}`;

  const [only, ...more] = pieces;
  if (only !== undefined && more.length === 0) {
    const document = await get(urlOf(only), maxBytes, ctx.state);
    if (document.status !== "fetched") return document;
    return { status: "fetched", documents: [document], validators: document.validators };
  }

  const listed = await list(bucketUrl, pieces, (url) => get(url, MAX_LISTING_BYTES));
  if (!Array.isArray(listed)) return listed;
  if (listed.length === 0 && !allowEmpty) {
    return failed("no object in the bucket fits the address", true);
  }
  const chosen = listed.toSorted(lastChangedFirst).slice(0, rule.newest);
  // Goes by what the objects are, and not by when: one that is written anew
  // every hour and says the same is no news.
  const hash = contentHash(
    JSON.stringify(chosen.map(({ key, etag, changedAt }) => [key, etag || changedAt]).sort()),
  );
  if (ctx.state.contentHash === hash) return { status: "unchanged", reason: "same-content-hash" };

  const size = chosen.reduce((sum, object) => sum + object.size, 0);
  if (size > maxBytes) {
    const what = chosen.length > 1 ? `the ${chosen.length} newest objects are` : "the object is";
    return failed(
      `${what} larger than ${maxBytes} bytes, which is not read; see fetch.newest in docs/rules.md`,
      true,
    );
  }
  const documents: FetchedDocument[] = [];
  // Not by the sizes in the listing, which may be wrong.
  let left = maxBytes;
  for (const { key } of chosen) {
    const document = await get(urlOf(key), left);
    if (document.status !== "fetched") {
      // Also one that is gone since it was listed, which the next listing knows.
      const why = document.status === "failed" ? document.error : document.reason;
      return failed(`${key}: ${why}`, true);
    }
    documents.push(document);
    left -= document.body.length;
  }
  return { status: "fetched", documents, validators: { contentHash: hash } };
}

/** The last changed first, and of those changed at once the one whose name has the later date. */
function lastChangedFirst(a: ListedObject, b: ListedObject): number {
  const [x, y] = a.changedAt === b.changedAt ? [a.key, b.key] : [a.changedAt, b.changedAt];
  return x < y ? 1 : x > y ? -1 : 0;
}

/**
 * `https://endpoint/bucket/news/*.json` as the address of the bucket and what
 * is around each `*` in the key. One piece is a key without any.
 */
function parseAddress(
  address: string,
): { bucketUrl: string; pieces: string[] } | { error: string } {
  const { origin, pathname, search } = new URL(address);
  if (search) return { error: "an address in a bucket has no ?; write %3F for the character" };
  const [, bucket = "", ...rest] = pathname.split("/");
  const key = rest.join("/");
  if (bucket === "" || key === "" || key.endsWith("/")) {
    const folder = `${origin}/${bucket || "<bucket>"}/${key}`;
    return {
      error: `an address in a bucket is https://<endpoint>/<bucket>/<key>; for all in a folder write ${folder}*`,
    };
  }
  try {
    // A `*` that is part of a name is written %2A.
    const pieces = key.split("*").map(decodeURIComponent);
    if (pieces.length === 1 && !isAddressable(pieces[0] as string)) {
      return { error: "a name with . or .. between slashes has no address" };
    }
    return { bucketUrl: `${origin}/${encodeStrictly(decodeURIComponent(bucket))}`, pieces };
  } catch {
    return { error: "the address has a % that stands for nothing; write %25 for the character" };
  }
}

/**
 * Whether the address of a key leads to it. In one, `..` is the folder above,
 * however it is written: `posts/../../private/x` would be in another bucket.
 */
function isAddressable(key: string): boolean {
  // Half an emoji cannot be written in one at all.
  return key.isWellFormed() && !key.split("/").some((part) => part === "." || part === "..");
}

/**
 * Whether a key is what the pieces are around: each after the one before it.
 * Looked for from left to right and never again, so that no address takes long.
 */
function fits(key: string, pieces: string[]): boolean {
  const first = pieces[0] as string;
  const last = pieces.at(-1) as string;
  if (!key.startsWith(first)) return false;
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = key.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return key.length - last.length >= at && key.endsWith(last);
}

/** Every object that fits, a page of the listing at a time. */
async function list(
  bucketUrl: string,
  pieces: string[],
  get: (url: string) => ReturnType<typeof fetchDocument>,
): Promise<ListedObject[] | NothingFetched> {
  const found: ListedObject[] = [];
  let token: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = {
      "list-type": "2",
      prefix: pieces[0] as string,
      ...(token === null ? {} : { "continuation-token": token }),
    };
    const written = Object.entries(query).map(
      ([name, value]) => `${name}=${encodeStrictly(value)}`,
    );
    const answer = await get(`${bucketUrl}?${written.join("&")}`);
    if (answer.status !== "fetched") {
      return answer.status === "failed"
        ? { ...answer, error: `the bucket could not be listed: ${answer.error}` }
        : answer;
    }
    const xml = new TextDecoder().decode(answer.body);
    if (!/<ListBucketResult[\s>]/.test(xml)) {
      return failed("the bucket could not be listed: the answer is no listing", true);
    }
    const entries = xml.split("<Contents>").slice(1);
    if (entries.length > MAX_PAGE_OBJECTS) {
      return failed(`the bucket could not be listed: more than ${MAX_PAGE_OBJECTS} at once`, true);
    }
    for (const entry of entries) {
      const object = {
        key: valueIn(entry, "Key") ?? "",
        changedAt: valueIn(entry, "LastModified") ?? "",
        etag: valueIn(entry, "ETag") ?? "",
        size: Number(valueIn(entry, "Size") ?? 0),
      };
      // One without content is how folders are marked, and that a write is through.
      if (object.size === 0 || object.key.length > MAX_KEY_LENGTH) continue;
      if (fits(object.key, pieces) && isAddressable(object.key)) found.push(object);
    }
    token = valueIn(xml, "NextContinuationToken");
    if (valueIn(xml, "IsTruncated") !== "true") return found;
    // Not taken for the end: the newest may be in what is left.
    if (token === null) {
      return failed("the bucket could not be listed: there is more, and no way to it", true);
    }
  }
  return failed(
    `more than ${MAX_PAGES * MAX_PAGE_OBJECTS} objects start with "${pieces[0]}"; write more of the name before the first *`,
    false,
  );
}

/** The text of an element in the XML of S3, which has neither attributes nor CDATA in it. */
function valueIn(xml: string, name: string): string | null {
  const value = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
  return value === undefined ? null : unescapeXml(value);
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return text.replace(
    /&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi,
    (reference, hex?: string, decimal?: string, name?: string) => {
      if (name !== undefined) return NAMED[name] ?? reference;
      const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : reference;
    },
  );
}

/** What S3 calls an error: `NoSuchKey`, `SignatureDoesNotMatch`. More of use than a 403. */
async function readErrorCode(response: Response): Promise<string | null> {
  const { bytes } = await readBody(response, 10_000).catch(() => ({ bytes: new Uint8Array() }));
  return /<Code>(\w{1,60})<\/Code>/.exec(new TextDecoder().decode(bytes))?.[1] ?? null;
}
