import type { Storage } from "@tsuzuri/store";
import type postgres from "postgres";

import { createDerived, type Derived } from "./derived.ts";

/** A storage for a test that looks at nothing in it but through the code. */
export function memoryStorage(): Storage {
  const objects = new Map<string, Uint8Array>();
  return {
    describe: () => "memory:",
    locate: (key) => `memory:${key}`,
    put: async (key, body) => {
      objects.set(key, typeof body === "string" ? new TextEncoder().encode(body) : body);
    },
    get: async (key) => objects.get(key) ?? null,
    list: async (prefix) => [...objects.keys()].filter((key) => key.startsWith(prefix)).toSorted(),
  };
}

/** For a test of a service that only needs there to be one: nothing in storage is waited for. */
export function derivedForTest(sql: postgres.Sql, storage: Storage = memoryStorage()): Derived {
  return { ...createDerived({ sql, storage, log: () => {} }), isCaughtUp: () => true };
}
