import type { z } from "zod";

import { RuleError } from "./fields.ts";

/** Read a configuration as `schema` has it, or say in one line what is wrong. */
export function parseRule<T>(schema: z.ZodType<T>, config: unknown): T {
  const parsed = schema.safeParse(config);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => {
    const where = issue.path.join(".");
    return where ? `${where}: ${issue.message}` : issue.message;
  });
  throw new RuleError(issues.join("; "));
}
