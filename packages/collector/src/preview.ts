import type { NormalizedItem, Source, SourceKind } from "@tsuzuri/core";

import { createDeadline } from "./deadline.ts";
import type { Fetcher } from "./fetcher.ts";
import { normalizeFetched } from "./normalize-fetched.ts";
import { registry } from "./registry.ts";

export type PreviewOptions = {
  fetcher: Fetcher;
  timeoutMs: number;
  /** Ends it early, when whoever would answer is going away. */
  signal?: AbortSignal | undefined;
  sources?: ReadonlyMap<SourceKind, Source>;
};

export type PreviewResult = { items: NormalizedItem[] } | { error: string };

/**
 * What a subscription would deliver, without recording anything.
 *
 * For writing a rule. An article keeps the content it was first stored with, so
 * finding out by subscribing that the titles are wrong is finding out too late.
 */
export async function previewSubscription(
  subscription: { url: string; kind: SourceKind; config: Record<string, unknown> },
  { fetcher, timeoutMs, signal, sources = registry }: PreviewOptions,
): Promise<PreviewResult> {
  const { url, kind, config } = subscription;
  const source = sources.get(kind);
  if (!source) return { error: `no implementation for kind "${kind}"` };
  const deadline = createDeadline(timeoutMs);
  const ending = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    const fetching = source.fetchItems({
      url,
      config,
      state: { etag: null, lastModified: null, contentHash: null },
      fetch: (target, init) => fetcher(target, { ...init, deadline }),
      signal: ending,
    });
    // It ends the wait itself, even when the source ignores its signal; what
    // such a source says later is ignored.
    const result = await Promise.race([fetching, rejectsOnceAborted(ending)]);
    if (result.status === "failed") return { error: result.error };
    if (result.status === "unchanged") return { items: [] };
    const normalized = normalizeFetched(result.items, { baseUrl: url, fetchedAt: new Date() });
    // Rows with the same URL are one article, and the first is the one stored.
    const seen = new Set<string>();
    const items = normalized
      .map(({ item }) => item)
      .filter(({ id }) => !seen.has(id) && seen.add(id));
    return { items };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function rejectsOnceAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}
