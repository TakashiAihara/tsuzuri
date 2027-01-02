import { compareEvents, type EventStamp } from "./event.ts";

/**
 * Tags: the names a person, or a model with their leave, puts on articles.
 *
 * Unlike a label, a tag is a thing of its own with an id. Thousands of articles
 * can carry one, and with an id giving it another name is one change and not
 * thousands.
 *
 * What a person decided about an article and what a model attached to it are
 * kept apart, and the person's word counts: see `isTagged`.
 */

/** What there is to know about a tag besides its id. */
export type Tag = {
  name: string;
  /** Whether a model may attach it. Off for a tag made by hand. */
  byModel: boolean;
  createdAt: Date;
};

/** A person's word on whether an article carries a tag. */
export type TagDecision = "on" | "off";

/**
 * One recorded action. `op` is what the person did in one go: everything that
 * tagging five thousand articles recorded has the same one, and is taken back
 * together.
 *
 * `create_tag` and `update_tag` carry the whole tag as it is after the change,
 * as subscription events do. `create_tag` also brings back a deleted one, under
 * the id it had. `clear_tag` leaves an article without a decision, which only
 * undoing does: taking a tag off is a decision too. `reject_tag` is about a word
 * and no tag: a model suggested it as one, and the person does not want it.
 */
export type TagEvent = EventStamp & { userId: string; op: string } & (
    | { kind: "tag" | "untag" | "clear_tag"; tagId: string; itemId: string }
    | { kind: "create_tag" | "update_tag"; tagId: string; tag: Tag }
    | { kind: "delete_tag"; tagId: string; mergedInto: string | null }
    | { kind: "reject_tag"; word: string }
  );
export type TagItemEvent = Extract<TagEvent, { itemId: string }>;

export const TAG_ITEM_KINDS = ["tag", "untag", "clear_tag"] as const;

/** A tag that was deleted keeps what it was, so that it can come back. */
export type TagValue = {
  tag: Tag;
  /** Null for a tag that is there. `mergedInto` is the one that took its place. */
  deleted: { mergedInto: string | null } | null;
};

/**
 * Something that changes, as the last action left it. What the action before
 * it had left is what undoing goes back to; null where there was nothing.
 */
type Changed<T> = { value: T; before: T | null; op: string; at: Date };

export type TagState = { userId: string; tagId: string } & Changed<TagValue>;
export type TagDecisionState = {
  userId: string;
  tagId: string;
  itemId: string;
} & Changed<TagDecision | null>;

/** A word that is not to be suggested again. Nothing takes it back: making the tag goes before it. */
export type TagRejection = { userId: string; word: string; op: string; at: Date };

export type Tagging = {
  tags: TagState[];
  decisions: TagDecisionState[];
  rejections: TagRejection[];
};

const DECISIONS = { tag: "on", untag: "off", clear_tag: null } as const;

/**
 * What the events add up to, whatever order they are given in and however often
 * the same one is among them. The last event about a tag decides about the tag,
 * and the last about a tag on an article about that.
 *
 * `known` is what earlier events already added up to: an event no later than it
 * is part of it and is passed over. Only what an event is about is returned.
 */
export function foldTagging(
  events: Iterable<TagEvent>,
  known: Tagging = { tags: [], decisions: [], rejections: [] },
): Tagging {
  const tags = new Map(known.tags.map((state) => [tagKeyOf(state), state]));
  const decisions = new Map(known.decisions.map((state) => [decisionKeyOf(state), state]));
  const rejections = new Map(known.rejections.map((state) => [rejectionKeyOf(state), state]));
  const changedTags = new Map<string, TagState>();
  const changedDecisions = new Map<string, TagDecisionState>();
  const changedRejections = new Map<string, TagRejection>();
  const seen = new Set<string>();

  for (const event of [...events].sort(compareEvents)) {
    if (seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    const { userId, op, at } = event;

    if (event.kind === "reject_tag") {
      const key = rejectionKeyOf(event);
      const base = rejections.get(key);
      if (base && at <= base.at) continue;
      changedRejections.set(key, { userId, word: event.word, op, at });
      continue;
    }

    const { tagId } = event;
    if ("itemId" in event) {
      const key = decisionKeyOf(event);
      const base = decisions.get(key);
      if (base && at <= base.at) continue;
      const last = changedDecisions.get(key) ?? base;
      changedDecisions.set(key, {
        userId,
        tagId,
        itemId: event.itemId,
        value: DECISIONS[event.kind],
        before: last?.value ?? null,
        op,
        at,
      });
      continue;
    }

    const key = tagKeyOf(event);
    const base = tags.get(key);
    if (base && at <= base.at) continue;
    const last = changedTags.get(key) ?? base;
    // Deleting says nothing about what the tag was. Without its beginning there
    // is no tag to keep.
    if (event.kind === "delete_tag" && !last) continue;
    const value: TagValue =
      event.kind === "delete_tag"
        ? { tag: (last as TagState).value.tag, deleted: { mergedInto: event.mergedInto } }
        : { tag: event.tag, deleted: null };
    changedTags.set(key, { userId, tagId, value, before: last?.value ?? null, op, at });
  }
  return {
    tags: [...changedTags.values()],
    decisions: [...changedDecisions.values()],
    rejections: [...changedRejections.values()],
  };
}

function tagKeyOf({ userId, tagId }: { userId: string; tagId: string }): string {
  return `${userId} ${tagId}`;
}
function decisionKeyOf(of: { userId: string; tagId: string; itemId: string }): string {
  return `${tagKeyOf(of)} ${of.itemId}`;
}
function rejectionKeyOf({ userId, word }: { userId: string; word: string }): string {
  return `${userId} ${word}`;
}

/** Whether an article carries a tag. What the person decided goes before what a model did. */
export function isTagged(decision: TagDecision | null, attachedByModel: boolean): boolean {
  return decision === null ? attachedByModel : decision === "on";
}

/** An event before it has been given an id, a time and an operation. */
type Plain<T> = T extends unknown ? Omit<T, "eventId" | "at" | "op" | "userId"> : never;
export type TagChange = Plain<TagEvent>;

/** The change that puts a decision back to what it was before its last operation. */
export function undoneDecision({ tagId, itemId, before }: TagDecisionState): TagChange {
  const kind = before === "on" ? "tag" : before === "off" ? "untag" : "clear_tag";
  return { kind, tagId, itemId };
}

/** The same for a tag. One that had not been there is deleted. */
export function undoneTag({ tagId, value, before }: TagState): TagChange {
  if (before === null) return { kind: "delete_tag", tagId, mergedInto: null };
  if (before.deleted) return { kind: "delete_tag", tagId, mergedInto: before.deleted.mergedInto };
  return { kind: value.deleted ? "create_tag" : "update_tag", tagId, tag: before.tag };
}

/** The stored form of a tag's name, or null when nothing is left of it. */
export function normalizeTagName(name: string): string | null {
  const collapsed = name.normalize("NFC").replace(/\s+/gu, " ").trim();
  return collapsed === "" ? null : collapsed;
}

/**
 * What decides whether two names are the same tag. "AI", "ai" and full-width
 * "ＡＩ" are one, and so are "query planners" and "query-planners", which is
 * the form a model is asked to answer in.
 *
 * Only case, width and spacing are touched. Dropping everything outside ASCII
 * would throw away every Japanese name.
 */
export function tagKey(name: string): string | null {
  const key = name
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return key === "" ? null : key;
}
