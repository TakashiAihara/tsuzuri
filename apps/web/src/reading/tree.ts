import type { Source, Tag, UnreadResponse } from "@tsuzuri/api";

import { ALL, type Scope, sameScope, scopeKey } from "./scope.ts";

/**
 * What the sidebar lists: the tags, the labels with the feeds under them, and
 * the feeds that are under none.
 */

export type FeedNode = { scope: Scope; feed: Source; name: string; unread: number };
export type LabelNode = { scope: Scope; label: string; unread: number; feeds: FeedNode[] };
export type TagNode = { scope: Scope; tag: Tag; name: string; unread: number };
export type Tree = { unread: number; tags: TagNode[]; labels: LabelNode[]; unfiled: FeedNode[] };

export function feedName(feed: Pick<Source, "title" | "url">): string {
  if (feed.title) return feed.title;
  return feed.url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
}

export function buildTree(
  sources: readonly Source[],
  counts: UnreadResponse | undefined,
  tags: readonly Tag[] = [],
): Tree {
  const byFeed = new Map(counts?.sources.map(({ id, unread }) => [id, unread]));
  const byLabel = new Map(counts?.labels.map(({ label, unread }) => [label, unread]));
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

  const nodes = sources
    .map(
      (feed): FeedNode => ({
        scope: { kind: "feed", id: feed.id },
        feed,
        name: feedName(feed),
        unread: byFeed.get(feed.id) ?? 0,
      }),
    )
    .sort((a, b) => byName(a.name, b.name));

  const labels = [...new Set(sources.flatMap((feed) => feed.labels))].sort(byName).map(
    (label): LabelNode => ({
      scope: { kind: "label", label },
      label,
      unread: byLabel.get(label) ?? 0,
      feeds: nodes.filter((node) => node.feed.labels.includes(label)),
    }),
  );

  return {
    unread: counts?.total ?? 0,
    tags: tags
      .map((tag) => ({
        scope: { kind: "tag" as const, id: tag.id },
        tag,
        name: tag.name,
        unread: tag.unread,
      }))
      .sort((a, b) => byName(a.name, b.name)),
    labels,
    unfiled: nodes.filter((node) => node.feed.labels.length === 0),
  };
}

/** One line of the sidebar. A feed under two labels is on two lines. */
export type TreeLine = { key: string; scope: Scope; unread: number; parent: string | null };

/** The lines that show, top to bottom. */
export function visibleLines(tree: Tree, expanded: ReadonlySet<string>): TreeLine[] {
  const feedLine = (node: FeedNode, parent: string | null): TreeLine => ({
    key: `${parent ?? ""}/${scopeKey(node.scope)}`,
    scope: node.scope,
    unread: node.unread,
    parent,
  });
  return [
    { key: "all", scope: ALL, unread: tree.unread, parent: null },
    ...tree.tags.map(({ scope, unread }) => ({
      key: scopeKey(scope),
      scope,
      unread,
      parent: null,
    })),
    ...tree.labels.flatMap((node) => [
      { key: scopeKey(node.scope), scope: node.scope, unread: node.unread, parent: null },
      ...(expanded.has(node.label) ? node.feeds.map((feed) => feedLine(feed, node.label)) : []),
    ]),
    ...tree.unfiled.map((feed) => feedLine(feed, null)),
  ];
}

/** The line a step away, or the current one at either end. */
export function stepLine(lines: readonly TreeLine[], from: string | null, step: 1 | -1) {
  const index = lines.findIndex((line) => line.key === from);
  if (index < 0) return lines[0];
  return lines[Math.min(lines.length - 1, Math.max(0, index + step))];
}

/**
 * Where to read on once a scope is finished: the next one below it with
 * something unread, starting over at the top.
 *
 * Among its own kind only. After a label comes a label, or a feed under none;
 * after a feed the next feed, so that nothing is offered twice. After a tag
 * comes nothing: it was picked for what is under it.
 */
export function nextUnread(tree: Tree, scope: Scope): { scope: Scope; name: string } | null {
  if (scope.kind === "tag") return null;
  const labels = tree.labels.map((node) => ({ ...node, name: node.label }));
  const ring =
    scope.kind === "feed"
      ? [...tree.labels.flatMap((node) => node.feeds), ...tree.unfiled]
      : [...labels, ...tree.unfiled];
  const start = ring.findIndex((node) => sameScope(node.scope, scope));
  for (let step = 1; step <= ring.length; step++) {
    const node = ring[(start + step) % ring.length];
    if (node && node.unread > 0 && !sameScope(node.scope, scope)) {
      return { scope: node.scope, name: node.name };
    }
  }
  return null;
}
