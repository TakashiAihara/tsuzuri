import { readFeed } from "./feed-source.ts";
import { readPage } from "./page-source.ts";
import type { ReadJob, ReadResult } from "./read-apart.ts";
import { RuleError } from "./rules/fields.ts";

/**
 * The other side of `readApart`: takes one job, answers, and is ended by
 * whoever asked.
 */
async function read(job: ReadJob): Promise<ReadResult> {
  try {
    return job.kind === "feed"
      ? readFeed(job.rule, job.document)
      : await readPage(job.rule, job.documents);
  } catch (error) {
    if (error instanceof RuleError) return { error: error.message };
    return { error: `the rule failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

process.on("message", async (job: ReadJob) => process.send?.(await read(job)));
// Whoever asked is gone, however that went.
process.on("disconnect", () => process.exit());
