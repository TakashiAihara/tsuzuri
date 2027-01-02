import { describe, expect, test } from "bun:test";

import type { Source } from "@tsuzuri/core";

import type { Fetcher } from "./fetcher.ts";
import { previewSubscription } from "./preview.ts";

const URL_A = "https://a.example/feed.xml";
const item = (link: string, title: string) =>
  `<item><title>${title}</title><link>${link}</link></item>`;
const feed = (...items: string[]) =>
  new Response(`<rss version="2.0"><channel><title>t</title>${items.join("")}</channel></rss>`);

const preview = (fetcher: Fetcher, config: Record<string, unknown> = {}, timeoutMs = 5000) =>
  previewSubscription({ url: URL_A, kind: "feed", config }, { fetcher, timeoutMs });

describe("previewSubscription", () => {
  test("answers with the articles as they would be stored", async () => {
    const result = await preview(
      async () => feed(item("/1?utm_source=x", "One"), item("/2", "Two"), item("/1", "One again")),
      { fields: { title: { replace: [{ pattern: "$", with: "!" }] } } },
    );
    if ("error" in result) throw new Error(result.error);
    expect(result.items.map(({ url, title }) => [url, title])).toEqual([
      ["https://a.example/1", "One!"],
      ["https://a.example/2", "Two!"],
    ]);
  });

  test("answers with the reason when there are none", async () => {
    expect(await preview(async () => new Response("", { status: 404 }))).toEqual({
      error: "HTTP 404",
    });
    expect(
      await preview(async () => {
        throw new Error("ECONNREFUSED");
      }),
    ).toEqual({ error: "ECONNREFUSED" });
    expect(
      await previewSubscription(
        { url: URL_A, kind: "plugin", config: {} },
        { fetcher: async () => feed(), timeoutMs: 5000 },
      ),
    ).toEqual({ error: 'no implementation for kind "plugin"' });
  });

  test("gives up on a site that does not answer", async () => {
    const silent: Fetcher = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    expect(await preview(silent, {}, 20)).toEqual({ error: "timed out after 20 ms" });
    // Or that nobody waits for any more, because the daemon is stopping.
    const stop = new AbortController();
    const stopped = previewSubscription(
      { url: URL_A, kind: "feed", config: {} },
      { fetcher: silent, timeoutMs: 5000, signal: stop.signal },
    );
    stop.abort(new Error("stopping"));
    expect(await stopped).toEqual({ error: "stopping" });
  });

  test("gives up on a source that ignores its signal", async () => {
    const deaf: Source = { id: "deaf", kind: "feed", fetchItems: () => new Promise(() => {}) };
    const given = { url: URL_A, kind: "feed" as const, config: {} };
    const sources = new Map([["feed" as const, deaf]]);
    const fetcher = async () => feed();
    expect(await previewSubscription(given, { fetcher, timeoutMs: 20, sources })).toEqual({
      error: "timed out after 20 ms",
    });
    const signal = AbortSignal.abort(new Error("stopping"));
    expect(await previewSubscription(given, { fetcher, timeoutMs: 5000, signal, sources })).toEqual(
      { error: "stopping" },
    );
  });
});
