import {
  type FeedRule,
  type FetchedItem,
  type PageRule,
  resolveImageUrl,
  resolveUrl,
} from "@tsuzuri/core";

import type { FetchedDocument } from "./fetch-document.ts";

/** What reading a document takes: where it came from, and what it says. */
export type ReadableDocument = Pick<FetchedDocument, "body" | "contentType" | "url">;

/** The articles in a document, or why there are none to be had. */
export type ReadResult = { items: FetchedItem[] } | { error: string };

export type ReadJob = { document: ReadableDocument } & (
  | { kind: "feed"; rule: FeedRule }
  | { kind: "rule"; rule: PageRule }
);

export const readable = ({ body, contentType, url }: FetchedDocument): ReadableDocument => ({
  body,
  contentType,
  url,
});

/**
 * The items that can be opened, with their addresses made absolute. With a URL
 * `required`, none among several is a rule that does not fit.
 */
export function openable(
  found: FetchedItem[],
  baseUrl: string,
  { required }: { required: boolean },
): ReadResult {
  const items = found.flatMap((item) => {
    const url = resolveUrl(item.url, baseUrl);
    // No URL means no identity and nothing to open. Skipping one entry beats
    // failing the whole feed.
    if (!url) return [];
    return [{ ...item, url, imageUrl: item.imageUrl && resolveImageUrl(item.imageUrl, baseUrl) }];
  });
  if (required && found.length > 0 && items.length === 0) {
    const example = found.find((item) => item.url)?.url.slice(0, 80);
    return { error: `fields.url found nothing that can be opened, for example "${example}"` };
  }
  return { items };
}

/** Far more than a rule that is written well takes on the largest page. */
const LIMIT_MS = 10_000;
/** Each takes a processor and some fifty megabytes while it runs. */
const MAX_AT_ONCE = 4;

let running = 0;
const waiting: (() => void)[] = [];

/**
 * Read a document with a rule in a process of its own.
 *
 * A rule holds expressions that somebody wrote, an agent perhaps, and they meet
 * a page that somebody else wrote. `a*a*a*a*b` on a line of a's, or a path that
 * looks through the whole page once for every row, takes minutes or for ever,
 * and nothing else runs in a JavaScript process meanwhile: no request is
 * answered, no time limit fires. A worker thread would not do, because a
 * regular expression does not stop when its thread is told to. A process does.
 */
export async function readApart(
  job: ReadJob,
  signal: AbortSignal,
  limitMs = LIMIT_MS,
): Promise<ReadResult> {
  await turn(signal);
  try {
    return await readInProcess(job, signal, limitMs);
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

async function turn(signal: AbortSignal): Promise<void> {
  while (running >= MAX_AT_ONCE) {
    signal.throwIfAborted();
    await new Promise<void>((resolve) => {
      const go = () => {
        signal.removeEventListener("abort", go);
        const at = waiting.indexOf(go);
        if (at >= 0) waiting.splice(at, 1);
        resolve();
      };
      waiting.push(go);
      signal.addEventListener("abort", go);
    });
  }
  signal.throwIfAborted();
  running += 1;
}

function readInProcess(job: ReadJob, signal: AbortSignal, limitMs: number): Promise<ReadResult> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      // Not asked to stop: it could be past listening.
      child.kill("SIGKILL");
      finish();
    };
    const stop = () => settle(() => reject(signal.reason));
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", new URL("./reader-process.ts", import.meta.url).pathname],
      {
        // It needs nothing from here, and here are keys and passwords.
        env: {},
        cwd: import.meta.dir,
        stdio: ["ignore", "ignore", "ignore"],
        serialization: "advanced",
        ipc: (result: ReadResult) => settle(() => resolve(result)),
        onExit: (_child, code, signalCode) =>
          settle(() =>
            resolve({ error: `the reader ended without an answer (${signalCode ?? code})` }),
          ),
      },
    );
    const timer = setTimeout(
      () =>
        settle(() =>
          resolve({ error: `the rule was not through with the document after ${limitMs} ms` }),
        ),
      limitMs,
    );
    signal.addEventListener("abort", stop);
    child.send(job);
  });
}
