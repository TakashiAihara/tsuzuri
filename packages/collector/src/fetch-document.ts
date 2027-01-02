import {
  contentHash,
  type FetchResult,
  type SourceContext,
  type SourceRequestInit,
} from "@tsuzuri/core";

import { RobotsDisallowedError } from "./fetcher.ts";
import { readBody } from "./read-body.ts";

/** What was fetched, when it is worth reading. */
export type FetchedDocument = {
  status: "fetched";
  body: Uint8Array;
  contentType: string | null;
  /** Where it came from in the end, after any redirects. */
  url: string;
  /** What the next fetch needs to tell whether anything changed. */
  validators: { contentHash: string; etag?: string; lastModified?: string };
};

/**
 * Fetch the subscription's URL, unless it has not changed since the last time.
 * What cannot be fetched is a result as well, ready to be passed on.
 */
export async function fetchDocument(
  ctx: SourceContext,
  {
    maxBytes = Number.POSITIVE_INFINITY,
    explain,
    ...init
  }: SourceRequestInit & {
    maxBytes?: number;
    /** What an answer that is an error says about it, if that is known to be of use. */
    explain?: (response: Response) => Promise<string | null>;
  } = {},
): Promise<FetchedDocument | Exclude<FetchResult, { status: "fetched" }>> {
  const headers = new Headers(init.headers);
  if (ctx.state.etag) headers.set("If-None-Match", ctx.state.etag);
  if (ctx.state.lastModified) headers.set("If-Modified-Since", ctx.state.lastModified);

  let response: Response;
  try {
    response = await ctx.fetch(ctx.url, { ...init, headers, signal: ctx.signal });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The site has said no. It may change its mind, but not by the hour.
    return error instanceof RobotsDisallowedError
      ? {
          status: "failed",
          error: `${message}; see fetch.robots in docs/rules.md`,
          retryable: false,
        }
      : { status: "failed", error: message, retryable: true };
  }

  const why = response.ok || response.status === 304 ? null : await explain?.(response);
  // Not going to be read, and a stream nobody reads keeps its connection.
  if (!response.ok) await response.body?.cancel().catch(() => {});

  if (response.status === 304) {
    return { status: "unchanged", reason: "not-modified" };
  }

  if (!response.ok) {
    return {
      status: "failed",
      error: `HTTP ${response.status}${why ? ` (${why})` : ""}`,
      // 4xx other than rate limiting means the subscription itself is wrong;
      // retrying on a schedule will not fix a 404.
      retryable: response.status >= 500 || response.status === 429,
    };
  }

  const { bytes: body, complete } = await readBody(response, maxBytes);
  if (!complete) {
    const error = `the document is larger than ${maxBytes} bytes, which is not read`;
    return { status: "failed", error, retryable: true };
  }
  const hash = contentHash(body);

  // The real change gate. A large share of servers ignore If-None-Match and
  // return 200 with a byte-identical body forever; CDNs rewrite ETags so the
  // conditional request stops matching at all.
  if (ctx.state.contentHash && ctx.state.contentHash === hash) {
    return { status: "unchanged", reason: "same-content-hash" };
  }

  const etag = response.headers.get("etag");
  const lastModified = response.headers.get("last-modified");
  return {
    status: "fetched",
    body,
    contentType: response.headers.get("content-type"),
    url: response.url || ctx.url,
    validators: {
      contentHash: hash,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
    },
  };
}
