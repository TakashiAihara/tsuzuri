import { describe, expect, test } from "bun:test";
import type { FeedRule } from "@tsuzuri/core";

import { type ReadJob, readApart } from "./read-apart.ts";

const job = (title: string, rule: FeedRule): ReadJob => ({
  kind: "feed",
  rule,
  document: {
    url: "https://example.com/feed.xml",
    contentType: "application/rss+xml",
    body: new TextEncoder().encode(
      `<rss version="2.0"><channel><title>t</title><item><title>${title}</title><link>/1</link></item></channel></rss>`,
    ),
  },
});
const replacing = (pattern: string, replacement = ""): FeedRule => ({
  fields: { title: { replace: [{ pattern, with: replacement }] } },
});
const never = new AbortController().signal;

/** Takes longer than anybody waits, on a line of a's. */
const ENDLESS = replacing("a*a*a*a*a*a*b");
const LINE = "a".repeat(500);

describe("readApart", () => {
  test("answers with what the rule makes of the document", async () => {
    expect(await readApart(job("PR: One", replacing("^PR: ")), never)).toMatchObject({
      items: [{ title: "One", url: "https://example.com/1", delivered: { title: "PR: One" } }],
    });
  });

  test("a rule without an end is given up on, and nothing else waits for it", async () => {
    const startedAt = performance.now();
    const endless = readApart(job(LINE, ENDLESS), never, 700);
    let ticks = 0;
    const clock = setInterval(() => {
      ticks += 1;
    }, 20);
    const other = await readApart(job("One", replacing("x")), never);
    expect(other).toHaveProperty("items");
    expect(performance.now() - startedAt).toBeLessThan(700);
    expect(await endless).toEqual({
      error: "the rule was not through with the document after 700 ms",
    });
    clearInterval(clock);
    expect(ticks).toBeGreaterThan(15);
  });

  // Where the system says how much memory a process has.
  test.if(process.platform === "linux")(
    "a file that unpacks without an end is given up on",
    async () => {
      const body = new Uint8Array(
        await Bun.file(new URL("fixtures/zeros.parquet", import.meta.url)).arrayBuffer(),
      );
      const document = { url: "https://example.com/zeros.parquet", contentType: null, body };
      const rule = {
        rows: { type: "parquet" as const },
        fields: { url: { from: "id" }, title: { from: "zeros[0]" } },
      };
      expect(await readApart({ kind: "rule", rule, documents: [document] }, never)).toEqual({
        error: "reading the document took more than 1000 MB of memory",
      });
    },
  );

  test("a rule that makes a text without an end is stopped by its size", async () => {
    const rule: FeedRule = {
      fields: { title: { replace: Array(9).fill({ pattern: ".", with: "$&".repeat(10) }) } },
    };
    expect(await readApart(job("abc", rule), never)).toEqual({
      error: "fields.title: replace made it longer than 5000000 characters",
    });
  });

  test("more than run at once all get their turn", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, n) => readApart(job(`T${n}`, replacing("^T")), never)),
    );
    expect(results).toMatchObject(
      Array.from({ length: 10 }, (_, n) => ({ items: [{ title: String(n) }] })),
    );
  });

  test("whoever stops waiting, running or in line, makes room", async () => {
    const stop = new AbortController();
    const given = Array.from({ length: 6 }, () => readApart(job(LINE, ENDLESS), stop.signal));
    const settled = Promise.allSettled(given);
    const after = readApart(job("One", replacing("x")), never);
    await Bun.sleep(50);
    stop.abort(new Error("stopping"));
    expect((await settled).map((result) => result.status)).toEqual(Array(6).fill("rejected"));
    expect(await after).toHaveProperty("items");
    // Given up on before it started.
    await expect(readApart(job("One", replacing("x")), stop.signal)).rejects.toThrow("stopping");
  });
});
