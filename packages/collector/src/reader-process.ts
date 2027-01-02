import { readFeed } from "./feed-source.ts";
import { readPage } from "./page-source.ts";
import type { ReadJob, ReadResult } from "./read-apart.ts";
import { RuleError } from "./rules/fields.ts";

/**
 * The other side of `readApart`: takes one job, answers, and is ended by
 * whoever asked.
 */
function read(job: ReadJob): ReadResult {
  try {
    return job.kind === "feed"
      ? readFeed(job.rule, job.document)
      : readPage(job.rule, job.document);
  } catch (error) {
    if (error instanceof RuleError) return { error: error.message };
    return { error: `the rule failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

process.on("message", (job: ReadJob) => process.send?.(read(job)));
// Whoever asked is gone, however that went.
process.on("disconnect", () => process.exit());
