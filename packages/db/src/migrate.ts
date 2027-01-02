import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type postgres from "postgres";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

export type MigrationResult = {
  applied: string[];
  skipped: string[];
};

/**
 * Apply pending SQL migrations in filename order.
 *
 * Hand-written SQL rather than generated migrations because the schema needs
 * things a generator will not emit: CREATE EXTENSION, functions, and
 * CHECK constraints. Each file runs inside a transaction, so a failure leaves
 * the database on the last complete migration rather than half-way through one.
 *
 * Two processes can start at once on a database that is behind. One waits for
 * the other and then finds the work done.
 */
export async function migrate(sql: postgres.Sql): Promise<MigrationResult> {
  await alone(sql, async (tx) => {
    await tx`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `;
  });

  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();

  const alreadyApplied = new Set(
    (await sql<{ name: string }[]>`SELECT name FROM schema_migrations`).map((row) => row.name),
  );

  const result: MigrationResult = { applied: [], skipped: [] };

  for (const file of files) {
    if (alreadyApplied.has(file)) {
      result.skipped.push(file);
      continue;
    }

    const statements = await readFile(join(MIGRATIONS_DIR, file), "utf8");

    const applied = await alone(sql, async (tx) => {
      const [done] = await tx`SELECT 1 FROM schema_migrations WHERE name = ${file}`;
      if (done) return false;
      await tx.unsafe(statements);
      await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
      return true;
    });

    (applied ? result.applied : result.skipped).push(file);
  }

  return result;
}

/** A transaction that only one process is in at a time. */
function alone<T>(sql: postgres.Sql, work: (tx: postgres.TransactionSql) => Promise<T>) {
  return sql.begin(async (tx) => {
    // Any number will do, as long as nothing else in the database uses it.
    await tx`SELECT pg_advisory_xact_lock(${0x747a_0000})`;
    return work(tx);
  });
}
