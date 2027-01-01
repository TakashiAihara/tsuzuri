import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { ITEM_STATE_KINDS, type ItemStateEvent } from "@tsuzuri/core";
import { appendItemStateEvents, type Storage } from "@tsuzuri/store";
import { z } from "zod";

/** An event could not be put where it is safe. */
export class SpoolError extends Error {}

/** Where events go before the request that made them is answered. */
export type Spool = {
  /** Those that are not in storage yet, oldest first. */
  pending: () => readonly ItemStateEvent[];
  load: () => Promise<void>;
  append: (events: ItemStateEvent[]) => Promise<void>;
  /** Forget the oldest `count` events: storage has them. */
  drop: (count: number) => Promise<void>;
};

const lineSchema = z.object({
  eventId: z.string().min(1),
  at: z.iso.datetime().transform((value) => new Date(value)),
  kind: z.enum(ITEM_STATE_KINDS),
  userId: z.guid(),
  // As storage wants it: one it refuses would hold up every flush after it.
  itemId: z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters"),
});

/**
 * Item-state events that are not in storage yet, on local disk.
 *
 * One JSON object per line, in the order they were made. An event is on disk
 * before the request that made it is answered, so a crash loses none that was.
 *
 * Calls must not overlap; the caller queues them.
 */
export function createSpool(path: string): Spool {
  let pending: ItemStateEvent[] = [];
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
  const rewrite = async (events: ItemStateEvent[]): Promise<void> => {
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
    pending: (): readonly ItemStateEvent[] => pending,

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
        await rewrite(lines.map(parseLine));
      }),

    append: (events: ItemStateEvent[]): Promise<void> =>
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
 * have arrived; the article then changes at the next rebuild, unless it has
 * been marked again since. So does one that arrived while its commit failed, if
 * the process ends before the next change shows it.
 */
export function createWriteThrough(storage: Storage, now: () => Date): Spool {
  return {
    pending: () => [],
    load: async () => {},
    append: async ([first, ...rest]) => {
      if (!first) return;
      try {
        await appendItemStateEvents(storage, [first, ...rest], now());
      } catch (error) {
        throw new SpoolError(
          `cannot write to ${storage.describe()}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    },
    drop: async () => {},
  };
}

function encode(events: ItemStateEvent[]): Uint8Array {
  return Buffer.from(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
}

function parseLine(line: string, index: number): ItemStateEvent {
  try {
    return lineSchema.parse(JSON.parse(line));
  } catch (error) {
    // Not passed over: the article would turn unread at the next rebuild.
    throw new Error(`line ${index + 1} is not an event`, { cause: error });
  }
}
