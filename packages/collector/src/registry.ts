import type { Source, SourceKind } from "@tsuzuri/core";

import { feedSource } from "./feed-source.ts";
import { RuleError } from "./rules/fields.ts";

/**
 * Source implementations available to the pipeline, keyed by kind.
 *
 * P1 ships only the feed reader. Declarative YAML rules, TypeScript plugins and
 * external generators register here as they land, and nothing outside this file
 * needs to change when they do — which is the whole point of the Source
 * interface.
 */
export const registry = new Map<SourceKind, Source>([["feed", feedSource]]);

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
