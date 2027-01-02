import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema.ts";

export type Database = ReturnType<typeof createDatabase>["db"];

export type CreateDatabaseOptions = {
  /** libpq-style connection string. */
  url: string;
  /** Connection pool size. The daemon is the only writer, so this stays small. */
  max?: number;
};

/**
 * `url` without `channel_binding`, which postgres.js would pass on to the server
 * as a setting that no server knows. Neon puts it in the string it hands out.
 *
 * It asks for proof that nobody sits between the two ends. postgres.js cannot
 * bind the channel, and it takes any certificate for `sslmode=require`. So
 * `require` becomes what does give that proof: a certificate that is checked.
 */
export function forDriver(url: string): string {
  const start = url.indexOf("?");
  if (start < 0) return url;
  const base = url.slice(0, start);
  const params = new URLSearchParams(url.slice(start + 1));
  const binding = params.get("channel_binding");
  if (binding === null) return url;
  params.delete("channel_binding");
  if (binding === "require") params.set("sslmode", "verify-full");
  return params.size > 0 ? `${base}?${params}` : base;
}

/**
 * Open a connection pool and a Drizzle handle over it.
 *
 * Returns the raw postgres.js client too: the search functions and pgvector's
 * distances are expressed as raw SQL, and having the client to hand
 * avoids wrapping everything in Drizzle's sql`` template just to get there.
 *
 * The caller owns the lifetime and must call close().
 */
export function createDatabase(options: CreateDatabaseOptions) {
  const sql = postgres(forDriver(options.url), {
    max: options.max ?? 10,
    // Feed bodies and article HTML are large; leaving prepared statements on
    // for one-shot admin queries buys nothing.
    prepare: true,
    onnotice: () => {},
    // Compiling a query takes PostgreSQL longer than running it on tables of
    // this size: counting what is unread among 100,000 items took 1.0 s with
    // JIT and 0.1 s without.
    connection: { jit: "off" },
  });

  const db = drizzle(sql, { schema });

  return {
    db,
    sql,
    close: () => sql.end({ timeout: 5 }),
  };
}
