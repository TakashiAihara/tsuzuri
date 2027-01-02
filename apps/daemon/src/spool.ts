import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { z } from "zod";

/** An event could not be put where it is safe. */
export class SpoolError extends Error {}

/** Where events go before the request that made them is answered. */
export type Spool<E> = {
  /** Those that are not in storage yet, oldest first. */
  pending: () => readonly E[];
  load: () => Promise<void>;
  append: (events: E[]) => Promise<void>;
  /** Forget the oldest `count` events: storage has them. */
  drop: (count: number) => Promise<void>;
};

/**
 * Events that are not in storage yet, on local disk. `line` reads one back from
 * the JSON it was written as, and has to be as strict as storage: one that
 * storage refuses would hold up every flush after it.
 *
 * One JSON object per line, in the order they were made. An event is on disk
 * before the request that made it is answered, so a crash loses none that was.
 *
 * Calls must not overlap; the caller queues them.
 */
export function createSpool<E>(path: string, line: z.ZodType<E>): Spool<E> {
  let pending: E[] = [];
  /** How long the file is when it holds exactly `pending`. */
  let length = 0;

  /** Runs the work, and says which file it was about when it fails. */
  const attempt = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw new SpoolError(
        `${what} ${path}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  };

  /** Put exactly these events in the file: the old one or the new one, never a mix. */
  const rewrite = async (events: E[]): Promise<void> => {
    const bytes = encode(events);
    const temporary = `${path}.tmp`;
    const file = await open(temporary, "w");
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    // The rename as well: what is appended next is only as safe as the name.
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    pending = events;
    length = bytes.byteLength;
  };

  return {
    pending: (): readonly E[] => pending,

    /** Take up what an earlier process left, and make sure the file can be written. */
    load: (): Promise<void> =>
      attempt("cannot use the spool", async () => {
        await mkdir(dirname(path), { recursive: true });
        const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        // What follows the last line break was cut off while it was being
        // written, so nobody was told that it is recorded.
        const lines = text.slice(0, text.lastIndexOf("\n") + 1).split("\n");
        lines.pop();
        await rewrite(lines.map((text, index) => parseLine(line, text, index)));
      }),

    append: (events: E[]): Promise<void> =>
      attempt("cannot write to the spool", async () => {
        const bytes = encode(events);
        await mkdir(dirname(path), { recursive: true });
        const file = await open(path, "a");
        try {
          // An append that failed half way, or a file somebody removed.
          if ((await file.stat()).size !== length) {
            await rewrite([...pending, ...events]);
            return;
          }
          await file.writeFile(bytes);
          await file.datasync();
        } finally {
          await file.close();
        }
        pending = [...pending, ...events];
        length += bytes.byteLength;
      }),

    drop: (count) => attempt("cannot rewrite the spool", () => rewrite(pending.slice(count))),
  };
}

/**
 * No spool: an event goes to storage at once, and nothing ever waits.
 *
 * For a daemon whose disk goes when it does. Every change then costs a round
 * trip and an object of its own. A write that is reported as failed may still
 * have arrived; what it is about then changes at the next rebuild, unless it
 * has been changed again since. So does one that arrived while its commit failed,
 * if the process ends before the next change shows it.
 */
export function createWriteThrough<E>(
  storage: string,
  write: (events: [E, ...E[]]) => Promise<unknown>,
): Spool<E> {
  return {
    pending: () => [],
    load: async () => {},
    append: async ([first, ...rest]) => {
      if (!first) return;
      try {
        await write([first, ...rest]);
      } catch (error) {
        throw new SpoolError(
          `cannot write to ${storage}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    },
    drop: async () => {},
  };
}

function encode(events: unknown[]): Uint8Array {
  return Buffer.from(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
}

function parseLine<E>(line: z.ZodType<E>, text: string, index: number): E {
  try {
    return line.parse(JSON.parse(text));
  } catch (error) {
    // Not passed over: the article would turn unread at the next rebuild.
    throw new Error(`line ${index + 1} is not an event`, { cause: error });
  }
}
