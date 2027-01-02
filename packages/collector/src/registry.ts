import type { Source, SourceContext, SourceKind } from "@tsuzuri/core";

import type { Deadline } from "./deadline.ts";
import { feedSource } from "./feed-source.ts";
import type { Fetcher } from "./fetcher.ts";
import { pageSource } from "./page-source.ts";
import { RuleError } from "./rules/fields.ts";

/**
 * Source implementations available to the pipeline, keyed by kind.
 *
 * Feeds and rules are here. TypeScript plugins and external generators register
 * here as they land, and nothing outside this file
 * needs to change when they do — which is the whole point of the Source
 * interface.
 */
export const registry = new Map<SourceKind, Source>([
  [feedSource.kind, feedSource],
  [pageSource.kind, pageSource],
]);

/**
 * How a source of this kind fetches: with the pipeline's client and time limit,
 * and asking robots.txt first unless the URL is a feed.
 */
export function sourceFetch(
  kind: SourceKind,
  fetcher: Fetcher,
  deadline: Deadline,
): SourceContext["fetch"] {
  const robots = kind !== "feed" && kind !== "external";
  return (url, init) => fetcher(url, { robots, ...init, deadline });
}

/**
 * The configuration of a subscription in the form to record. Throws a RuleError
 * that says what is wrong with it.
 */
export function checkSourceConfig(
  kind: SourceKind,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const check = registry.get(kind)?.checkConfig;
  if (check) return check(config);
  if (Object.keys(config).length > 0) throw new RuleError(`kind "${kind}" takes no configuration`);
  return {};
}
