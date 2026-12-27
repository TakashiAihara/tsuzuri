import type postgres from "postgres";

/**
 * A value as a jsonb parameter; write `${jsonb(sql, value)}::jsonb`.
 *
 * sql.json() is not safe on a drizzle()-wrapped client: drizzle replaces the
 * jsonb serializer with an identity passthrough, so a Parameter typed jsonb
 * would put a raw array on the wire and the driver would crash writing it.
 * Sending the JSON text as a text parameter (oid 25) and letting ::jsonb
 * parse it server-side works on patched and unpatched clients alike.
 */
export function jsonb(sql: postgres.Sql | postgres.TransactionSql, value: unknown) {
  return sql.typed(JSON.stringify(value), 25);
}
