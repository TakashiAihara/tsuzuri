import type { FetchResult, SourceKind } from "./types.ts";

/**
 * What a source knows about its own last fetch.
 *
 * Passed in rather than read from the database by the source itself, so that
 * sources stay pure functions of their input and can be tested without a DB.
 */
export type FetchState = {
  etag: string | null;
  lastModified: string | null;
  /** Hash of the last body we actually processed. */
  contentHash: string | null;
};

export type SourceRequestInit = RequestInit & {
  /**
   * Whether the site's robots.txt is asked first. It is for every kind of
   * subscription but feeds, which are published to be polled; an
   * implementation says so here when it is to be otherwise.
   */
  robots?: boolean;
  /**
   * Whether the request waits until the host has had its rest, as every one
   * does unless this is `false`. For what follows a request that did wait.
   */
  inTurn?: boolean;
  /**
   * What the subscription's rule adds to the request. Apart from `headers`,
   * because only here `${NAME}` stands for a secret.
   */
  additions?: RequestAdditions;
};

export type RequestAdditions = {
  headers?: Record<string, string> | undefined;
  query?: Record<string, string> | undefined;
  /** Sign the request the way S3 wants it, with these. */
  signature?: S3Credentials | undefined;
};

export type S3Credentials = { accessKeyId: string; secretAccessKey: string; region: string };

/** Everything a source implementation is allowed to reach for. */
export type SourceContext = {
  /** The subscription's configured URL. */
  url: string;
  /** Free-form per-source configuration, validated by the implementation. */
  config: Record<string, unknown>;
  state: FetchState;
  /** Fetch with the pipeline's timeout, user agent and rate limiting applied. */
  fetch: (url: string, init?: SourceRequestInit) => Promise<Response>;
  signal: AbortSignal;
};

/**
 * A way of turning a subscription into items.
 *
 * The pipeline holds only this interface. Feeds, external generators,
 * declarative rules and TypeScript plugins are all just implementations, which
 * is what keeps "add a new kind of source" from meaning "edit the core".
 */
export type Source = {
  kind: SourceKind;
  /** Stable identifier, unique within a kind. */
  id: string;
  /** Decide whether this implementation handles a given URL. Used at subscribe time. */
  matches?: (url: string) => boolean;
  /**
   * The configuration in the form to record, or an error saying what is wrong
   * with it. Used when a person writes it, so that a mistake is answered then
   * and not by a subscription that never works. An implementation without this
   * takes no configuration.
   */
  checkConfig?: (config: Record<string, unknown>) => Record<string, unknown>;
  fetchItems: (ctx: SourceContext) => Promise<FetchResult>;
};

/** Identity helper that gives plugin authors type checking without a build step. */
export function defineSource(source: Source): Source {
  return source;
}
