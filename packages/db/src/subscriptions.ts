import type { Subscription } from "@tsuzuri/core";
import type postgres from "postgres";

import { clustersOfSource, refreshCluster } from "./clustering.ts";
import { jsonb } from "./json.ts";

/**
 * Wait for whoever else is writing many rows of `sources`, until this
 * transaction ends. A projection and the copy of the collector's fetch state
 * touch the same rows in no common order and would deadlock. Linking items to
 * subscriptions does not write them and does not wait.
 */
export async function lockSourceWrites(tx: postgres.TransactionSql): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('tsuzuri.sources'))`;
}

/** A `sources` row that a projection removed. */
export type DroppedSource = { id: string; url: string };

/**
 * Make `sources` hold exactly these subscriptions.
 *
 * The whole list every time rather than the one change: the list is short, and
 * a row that was edited by hand is put right by whatever is recorded next. One
 * that went missing comes back without its item_sources links, which only a
 * rebuild makes again. Fetch-state columns are left alone; the loader copies
 * them from the collector's state. Returns the rows that were removed, whose
 * links go with them.
 */
export async function projectSubscriptions(
  tx: postgres.TransactionSql,
  subscriptions: Subscription[],
): Promise<DroppedSource[]> {
  await lockSourceWrites(tx);
  const ids = subscriptions.map((subscription) => subscription.id);
  const gone = await tx<DroppedSource[]>`
    SELECT id, url FROM sources WHERE id <> ALL(${ids}::uuid[])
  `;

  if (gone.length > 0) {
    // The clusters a removed subscription's items belong to are refreshed in
    // the same transaction. A representative carried only by it can no longer
    // be listed, and the collapsed timeline shows a story through its
    // representative alone -- so without the refresh the whole story, reports
    // from feeds still followed included, would vanish.
    const affected = new Set<string>();
    for (const source of gone) {
      for (const clusterId of await clustersOfSource(tx, source.id)) affected.add(clusterId);
    }
    // Before the upsert: subscribing again to a URL is a new id, and the row
    // it replaces holds the unique (user_id, url) until it is gone.
    await tx`DELETE FROM sources WHERE id = ANY(${gone.map((source) => source.id)}::uuid[])`;
    for (const clusterId of affected) await refreshCluster(tx, clusterId);
  }

  // Rows that are already right are not touched, and so not locked: writing all
  // of them would make one renamed label wait for, or deadlock with, a load
  // that is linking items to any other subscription.
  const wanted = tx`
    SELECT * FROM jsonb_to_recordset(${jsonb(tx, subscriptions.map(toRecord))}::jsonb)
      AS t(
        id uuid, user_id uuid, kind text, url text, title text, site_url text,
        config jsonb, disabled boolean, labels text[],
        fetch_interval_seconds integer, created_at timestamptz
      )
  `;

  // status holds the person's choice and the collector's finding in one
  // column. Only the choice is written here: turning a subscription off, and
  // taking that back. What the collector found stays as it is, and after a
  // subscription is turned on again the next sync from its state fills it in.
  await tx`
    UPDATE sources s
    SET user_id = w.user_id,
        kind = w.kind,
        url = w.url,
        title = w.title,
        site_url = w.site_url,
        config = w.config,
        status = CASE
          WHEN w.disabled THEN 'disabled'
          WHEN s.status = 'disabled' THEN 'active'
          ELSE s.status
        END,
        labels = w.labels,
        fetch_interval_seconds = w.fetch_interval_seconds,
        created_at = w.created_at,
        updated_at = now()
    FROM (${wanted}) w
    WHERE s.id = w.id
      AND (s.user_id, s.kind, s.url, s.title, s.site_url, s.config, s.status = 'disabled', s.labels,
           s.fetch_interval_seconds, s.created_at)
        IS DISTINCT FROM
          (w.user_id, w.kind, w.url, w.title, w.site_url, w.config, w.disabled, w.labels,
           w.fetch_interval_seconds, w.created_at)
  `;

  await tx`
    INSERT INTO sources (
      id, user_id, kind, url, title, site_url, config, status, labels,
      fetch_interval_seconds, created_at
    )
    SELECT id, user_id, kind, url, title, site_url, config,
           CASE WHEN disabled THEN 'disabled' ELSE 'active' END, labels,
           fetch_interval_seconds, created_at
    FROM (${wanted}) w
    WHERE NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = w.id)
  `;

  return [...gone];
}

function toRecord(subscription: Subscription) {
  return {
    id: subscription.id,
    user_id: subscription.userId,
    kind: subscription.kind,
    url: subscription.url,
    title: subscription.title,
    site_url: subscription.siteUrl,
    config: subscription.config,
    disabled: subscription.disabled,
    labels: subscription.labels,
    fetch_interval_seconds: subscription.fetchIntervalSeconds,
    created_at: subscription.createdAt.toISOString(),
  };
}
