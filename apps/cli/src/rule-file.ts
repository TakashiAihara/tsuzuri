import { readFile } from "node:fs/promises";

import type { Source } from "@tsuzuri/api";
import { z } from "zod";

/**
 * A subscription written down in a YAML (or JSON) file, with the rule that
 * makes articles of what it fetches. See docs/rules.md.
 *
 * Only what is around the rule is looked at here. The rule itself is for the
 * daemon to check, which says what is wrong with it.
 */
export type RuleFile = {
  url?: string | undefined;
  title?: string | undefined;
  labels?: string[] | undefined;
  rule: Record<string, unknown>;
};

const fileSchema = z.looseObject({
  url: z.string().optional(),
  title: z.string().optional(),
  labels: z.array(z.string()).optional(),
});

export async function readRuleFile(path: string): Promise<RuleFile> {
  const text = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (error) {
    throw new Error(`${path} is not YAML: ${error instanceof Error ? error.message : error}`);
  }
  const file = fileSchema.safeParse(parsed);
  if (!file.success) {
    const [issue] = file.error.issues;
    throw new Error(
      `${path}: ${[issue?.path.join("."), issue?.message].filter(Boolean).join(": ")}`,
    );
  }
  const { url, title, labels, ...rule } = file.data;
  return { url, title, labels, rule };
}

/** The same file for a subscription there is, so that it can be edited and given back. */
export function writeRuleFile(source: Pick<Source, "url" | "config">): string {
  return `${Bun.YAML.stringify({ url: source.url, ...source.config }, null, 2)}\n`;
}

/** A rule that says how to find the rows is for a page; without, the URL is a feed. */
export function kindOf(rule: Record<string, unknown>): "feed" | "rule" {
  return rule.rows === undefined ? "feed" : "rule";
}
