import { readFile } from "node:fs/promises";
import { join } from "node:path";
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

export type ReadJob =
  | { kind: "feed"; rule: FeedRule; document: ReadableDocument }
  | { kind: "rule"; rule: PageRule; documents: ReadableDocument[] };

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
/** Far more than what is read has in it, and less than what a host would miss. */
const LIMIT_MB = 1_000;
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
    signal.throwIfAborted();
    return await readInProcess(job, signal, limitMs);
  } finally {
    done();
  }
}

/** Returns with a place taken, which whoever leaves hands to the next in line. */
async function turn(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (running < MAX_AT_ONCE) {
    running += 1;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const take = () => {
      signal.removeEventListener("abort", leave);
      resolve();
    };
    const leave = () => {
      waiting.splice(waiting.indexOf(take), 1);
      reject(signal.reason);
    };
    waiting.push(take);
    signal.addEventListener("abort", leave, { once: true });
  });
}

function done(): void {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

function readInProcess(job: ReadJob, signal: AbortSignal, limitMs: number): Promise<ReadResult> {
  return new Promise((resolve, reject) => {
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      clearInterval(watch);
      signal.removeEventListener("abort", stop);
      // Not asked to stop: it could be past listening.
      child.kill("SIGKILL");
      finish();
    };
    const stop = () => settle(() => reject(signal.reason));
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", join(import.meta.dir, "reader-process.ts")],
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
    // A file of a kilobyte can say that it is a list of a billion zeros.
    const watch = setInterval(async () => {
      if ((await memoryOf(child.pid)) > LIMIT_MB) {
        settle(() =>
          resolve({ error: `reading the document took more than ${LIMIT_MB} MB of memory` }),
        );
      }
    }, 50);
    signal.addEventListener("abort", stop);
    child.send(job);
  });
}

/** The megabytes a process has, or 0 where the system does not say it this way, as only Linux does. */
async function memoryOf(pid: number): Promise<number> {
  const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
  return Number(/^VmRSS:\s*(\d+) kB/m.exec(status)?.[1] ?? 0) / 1024;
}
