import {
  foldTagging,
  isTagged,
  normalizeTagName,
  type Tag,
  type TagChange,
  type TagDecision,
  type TagDecisionState,
  type TagEvent,
  type Tagging,
  type TagRejection,
  type TagState,
  tagKey,
  undoneDecision,
  undoneTag,
} from "@tsuzuri/core";
import {
  DEFAULT_USER_ID,
  lockTags,
  modelTagged,
  readTagDecisions,
  readTagRejections,
  readTags,
  replaceTagging,
  taggedItemIds,
  taggingIsEmpty,
  writeTagging,
} from "@tsuzuri/db";
import { appendTagEvents, hasTagEvents, readTagEvents } from "@tsuzuri/store";
import type postgres from "postgres";
import { z } from "zod";

import { createJournal, type JournalDeps, type JournalKind } from "./journal.ts";

/**
 * Tags on articles. The one place in the daemon that makes, changes and removes
 * a tag, that puts one on an article or takes it off, and that says which words
 * are not to become one. How it is recorded is
 * the journal's; what a model attaches is not a person's action and is not
 * recorded here (enrich/enrichment.ts).
 *
 * Everything done in one go is one operation, and can be taken back as one.
 */

const common = {
  eventId: z.string().min(1),
  at: z.iso.datetime().transform((value) => new Date(value)),
  userId: z.guid(),
  op: z.string().min(1),
};
const aboutTag = { ...common, tagId: z.guid() };
const tagSchema: z.ZodType<Tag> = z.object({
  name: z.string().min(1),
  byModel: z.boolean(),
  createdAt: z.iso.datetime().transform((value) => new Date(value)),
});
const tagEventLine: z.ZodType<TagEvent> = z.discriminatedUnion("kind", [
  z.object({
    ...aboutTag,
    kind: z.enum(["tag", "untag", "clear_tag"]),
    itemId: z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters"),
  }),
  z.object({ ...aboutTag, kind: z.enum(["create_tag", "update_tag"]), tag: tagSchema }),
  z.object({ ...aboutTag, kind: z.literal("delete_tag"), mergedInto: z.guid().nullable() }),
  z.object({ ...common, kind: z.literal("reject_tag"), word: z.string().min(1) }),
]);

const TAGGING: JournalKind<TagEvent> = {
  name: "tags",
  things: "tags and what they were put on",
  line: tagEventLine,
  inStorage: { any: hasTagEvents, read: readTagEvents, append: appendTagEvents },
  inPostgres: {
    isEmpty: taggingIsEmpty,
    show: async (tx, events) => {
      const itemIds = [
        ...new Set(events.flatMap((event) => ("itemId" in event ? [event.itemId] : []))),
      ];
      const known = {
        tags: await readTags(tx),
        decisions: await readTagDecisions(tx, { itemIds }),
        rejections: await readTagRejections(tx),
      };
      await writeTagging(tx, foldTagging(events, known));
    },
    replace: (tx, events) => replaceTagging(tx, foldTagging(events)),
    asEvents: async (sql) =>
      asEvents({
        tags: await readTags(sql),
        decisions: await readTagDecisions(sql),
        rejections: await readTagRejections(sql),
      }),
  },
  aboutOf: (event) => {
    if (event.kind === "reject_tag") return `${event.userId} rejected ${event.word}`;
    return `${event.userId} ${event.tagId}${"itemId" in event ? ` ${event.itemId}` : ""}`;
  },
};

/** The operation of what was there before there were any, as in migration 0013. */
const BEFORE_EVENTS = "before-events";

/** The events that would have led to what was there before there were any. */
function asEvents({ tags, decisions, rejections }: Tagging): TagEvent[] {
  const event = (
    state: TagState | TagDecisionState | TagRejection,
    change: TagChange,
    at = state.at,
  ) =>
    ({
      ...change,
      eventId: crypto.randomUUID(),
      userId: state.userId,
      op: state.op,
      at,
    }) as TagEvent;
  /** The last one is what the last operation did, and the others lead up to it. */
  const inOrder = (state: TagState | TagDecisionState, changes: TagChange[]) =>
    changes.map((change, index) => {
      const later = changes.length - 1 - index;
      if (later === 0) return event(state, change);
      return event({ ...state, op: BEFORE_EVENTS }, change, new Date(state.at.getTime() - later));
    });

  return [
    ...tags.flatMap((state) => {
      const { tagId, before, value } = state;
      const changes: TagChange[] = [];
      let isThere = false;
      for (const { tag, deleted } of before ? [before, value] : [value]) {
        if (!isThere) changes.push({ kind: "create_tag", tagId, tag });
        else if (!deleted) changes.push({ kind: "update_tag", tagId, tag });
        if (deleted) changes.push({ kind: "delete_tag", tagId, mergedInto: deleted.mergedInto });
        isThere = deleted === null;
      }
      return inOrder(state, changes);
    }),
    ...decisions.flatMap((state) => {
      const { tagId, itemId, before, value } = state;
      const kindOf = (decision: TagDecision | null) =>
        decision === null ? "clear_tag" : decision === "on" ? "tag" : "untag";
      // Nobody ever decided: nothing to record.
      const decided = before === null ? (value === null ? [] : [value]) : [before, value];
      return inOrder(
        state,
        decided.map((decision) => ({ kind: kindOf(decision), tagId, itemId })),
      );
    }),
    ...rejections.map((state) => event(state, { kind: "reject_tag", word: state.word })),
  ];
}

/** There is no such tag, or not any more. */
export class NoSuchTagError extends Error {}
/** Another tag goes by this name. */
export class TagNameTakenError extends Error {
  constructor(readonly by: { id: string; name: string }) {
    super(`there is a tag "${by.name}" already`);
  }
}

/** A tag by its id, or by its name, which is made when there is none. */
export type TagRef = { id: string } | { name: string };

/**
 * What an operation did. `op` takes it back, and is null when there was nothing
 * to do. `changed` is how many articles look different for it.
 */
export type Operation = { op: string | null; changed: number };

export type TagService = ReturnType<typeof createTagging>;

export function createTagging(deps: JournalDeps) {
  const journal = createJournal(TAGGING, deps);
  type Tx = postgres.TransactionSql;

  const tagsOf = async (tx: Tx): Promise<TagState[]> =>
    (await readTags(tx)).filter((state) => state.userId === DEFAULT_USER_ID);
  const live = (state: TagState) => state.value.deleted === null;
  const keyOf = (state: TagState) => tagKey(state.value.tag.name);

  const find = (tags: TagState[], tagId: string): TagState => {
    const state = tags.find((one) => one.tagId === tagId);
    if (!state || !live(state)) throw new NoSuchTagError(`no tag with id ${tagId}`);
    return state;
  };
  const named = (tags: TagState[], name: string): TagState | undefined => {
    const key = tagKey(name);
    return tags.find((state) => live(state) && keyOf(state) === key);
  };

  /**
   * Do some changes as one operation. `plan` says which, and what is known
   * about what they change.
   *
   * No two tags go by one name. It is checked here, on what the changes add up
   * to, so that no way of getting there is forgotten: undoing a rename can run
   * into a tag made since.
   */
  const operate = (
    plan: (
      tx: Tx,
      tags: TagState[],
    ) => Promise<{
      changes: TagChange[];
      decisions?: TagDecisionState[];
      rejections?: TagRejection[];
      changed: number;
    }>,
  ): Promise<Operation> =>
    journal.record<Operation>(async (tx, stampAfter) => {
      await lockTags(tx);
      const tags = await tagsOf(tx);
      const { changes, decisions = [], rejections = [], changed } = await plan(tx, tags);
      if (changes.length === 0) return { events: [], result: { op: null, changed: 0 } };

      const op = crypto.randomUUID();
      const at = stampAfter([...tags, ...decisions, ...rejections].map((state) => state.at));
      const events = changes.map(
        (change) =>
          ({
            ...change,
            eventId: crypto.randomUUID(),
            at,
            op,
            userId: DEFAULT_USER_ID,
          }) as TagEvent,
      );
      const next = foldTagging(events, { tags, decisions, rejections });
      const after = new Map([...tags, ...next.tags].map((state) => [state.tagId, state]));
      for (const state of next.tags) {
        if (!live(state)) continue;
        const other = [...after.values()].find(
          (one) => one.tagId !== state.tagId && live(one) && keyOf(one) === keyOf(state),
        );
        if (other) throw new TagNameTakenError({ id: other.tagId, name: other.value.tag.name });
      }
      await writeTagging(tx, next);
      return { events, result: { op, changed } };
    });

  /** What is known about these tags on these items, and whether each carries each. */
  const carrying = async (tx: Tx, tagIds: string[], itemIds: string[]) => {
    const decisions = (await readTagDecisions(tx, { tagIds, itemIds })).filter(
      (state) => state.userId === DEFAULT_USER_ID,
    );
    const decided = new Map(
      decisions.map((state) => [`${state.itemId} ${state.tagId}`, state.value]),
    );
    const attached = await modelTagged(tx, tagIds, itemIds);
    const decision = (itemId: string, tagId: string) => decided.get(`${itemId} ${tagId}`) ?? null;
    const carries = (itemId: string, tagId: string) =>
      isTagged(decision(itemId, tagId), attached.has(`${itemId} ${tagId}`));
    return { decisions, decision, carries };
  };

  const newTag = (name: string, byModel: boolean) => {
    const tagId = crypto.randomUUID();
    const stored = normalizeTagName(name);
    if (stored === null || tagKey(stored) === null) throw new Error("a tag needs a name");
    const tag: Tag = { name: stored, byModel, createdAt: (deps.now ?? (() => new Date()))() };
    return { kind: "create_tag", tagId, tag } as const;
  };

  /**
   * Words that were rejected before that was an event. The journal records what
   * is older than all events by itself, but there can be events about tags from
   * before this kind.
   */
  let allRecorded = false;
  const recordRejections = async (): Promise<void> => {
    if (allRecorded) return;
    if ((await readTagRejections(deps.sql, { recorded: false })).length > 0) {
      const count = await journal.record(async (tx) => {
        const rejections = await readTagRejections(tx, { recorded: false });
        const events = asEvents({ tags: [], decisions: [], rejections });
        await writeTagging(tx, { tags: [], decisions: [], rejections });
        return { events, result: events.length };
      });
      deps.log(`recorded ${count} rejected suggestions from before they were events`);
    }
    allRecorded = true;
  };

  const { start, flush, stop } = journal;
  return {
    start,
    flush,
    stop,

    open: async (): Promise<void> => {
      await journal.open();
      await recordRejections();
    },
    rebuild: async (): Promise<void> => {
      await journal.open();
      await recordRejections();
      await journal.rebuild();
    },

    /** Make a tag that is on nothing yet. */
    create: async (name: string, byModel = false): Promise<Operation & { id: string }> => {
      const change = newTag(name, byModel);
      return {
        ...(await operate(async () => ({ changes: [change], changed: 0 }))),
        id: change.tagId,
      };
    },

    /** Give a tag another name, or say whether a model may use it. */
    change: (tagId: string, to: { name?: string | undefined; byModel?: boolean | undefined }) =>
      operate(async (_tx, tags) => {
        const { tag } = find(tags, tagId).value;
        const name = to.name === undefined ? tag.name : (normalizeTagName(to.name) ?? tag.name);
        const byModel = to.byModel ?? tag.byModel;
        const same = name === tag.name && byModel === tag.byModel;
        return {
          changes: same ? [] : [{ kind: "update_tag", tagId, tag: { ...tag, name, byModel } }],
          changed: 0,
        };
      }),

    /** Take a tag off everything and out of the list. */
    remove: (tagId: string) =>
      operate(async (tx, tags) => {
        find(tags, tagId);
        return {
          changes: [{ kind: "delete_tag", tagId, mergedInto: null }],
          changed: (await taggedItemIds(tx, DEFAULT_USER_ID, tagId)).length,
        };
      }),

    /**
     * Put `into` on everything that carries `tagId`, and delete that.
     *
     * One event for each article, and not a rule that one tag stands for the
     * other: with such a rule, taking `into` off an article later would bring
     * back what had been decided about the first. Also for one that carries
     * `into` already: when that is taken back one day, the article still carried
     * the other.
     *
     * Where the person had taken `tagId` off, they mean the same by `into`,
     * unless it is there. A model that says the word again would attach it.
     */
    merge: (tagId: string, into: string) =>
      operate(async (tx, tags) => {
        find(tags, tagId);
        find(tags, into);
        const itemIds = await taggedItemIds(tx, DEFAULT_USER_ID, tagId);
        const refused = (await readTagDecisions(tx, { tagIds: [tagId] })).flatMap((state) =>
          state.userId === DEFAULT_USER_ID && state.value === "off" ? [state.itemId] : [],
        );
        const about = [...itemIds, ...refused];
        const { decisions, decision, carries } = await carrying(tx, [into], about);
        return {
          changes: [
            ...itemIds.map((itemId): TagChange => ({ kind: "tag", tagId: into, itemId })),
            ...refused
              .filter((itemId) => decision(itemId, into) === null && !carries(itemId, into))
              .map((itemId): TagChange => ({ kind: "untag", tagId: into, itemId })),
            { kind: "delete_tag", tagId, mergedInto: into },
          ],
          decisions,
          changed: itemIds.length,
        };
      }),

    /**
     * Put tags on articles and take others off. Only what makes a difference is
     * recorded, so an article where it was so already is passed over by undoing
     * too. A tag that a model attached makes one: putting it on by hand is the
     * person's word, and stays when the model's is gone.
     */
    tagItems: (itemIds: readonly string[], add: TagRef[], remove: TagRef[]) =>
      operate(async (tx, tags) => {
        const ids = [...new Set(itemIds)];
        if (ids.length === 0) return { changes: [], changed: 0 };

        const made = new Map<string, ReturnType<typeof newTag>>();
        const on = new Set<string>();
        for (const ref of add) {
          if ("id" in ref) {
            on.add(find(tags, ref.id).tagId);
            continue;
          }
          const key = tagKey(ref.name) ?? "";
          const known = named(tags, ref.name)?.tagId ?? made.get(key)?.tagId;
          if (known === undefined) made.set(key, newTag(ref.name, false));
          on.add(known ?? (made.get(key)?.tagId as string));
        }
        const off = new Set<string>();
        for (const ref of remove) {
          const tagId = "id" in ref ? find(tags, ref.id).tagId : named(tags, ref.name)?.tagId;
          if (tagId !== undefined && !on.has(tagId)) off.add(tagId);
        }

        const { decisions, decision, carries } = await carrying(tx, [...on, ...off], ids);
        const changes = ids.flatMap((itemId): TagChange[] => [
          ...[...on]
            .filter((tagId) => decision(itemId, tagId) !== "on")
            .map((tagId) => ({ kind: "tag", tagId, itemId }) as const),
          ...[...off]
            .filter((tagId) => carries(itemId, tagId))
            .map((tagId) => ({ kind: "untag", tagId, itemId }) as const),
        ]);
        return {
          changes: [...made.values(), ...changes],
          decisions,
          changed: countItems(changes),
        };
      }),

    /**
     * Take an operation back: everything it changed is as it was before, except
     * for what was changed again since. A tag it made stays when a person has put
     * it on something else. What a model put it on does not keep it: the model
     * only did because the tag was there, and does again if this is undone.
     */
    undo: (op: string) =>
      operate(async (tx, tags) => {
        const decisions = (await readTagDecisions(tx, { op })).filter(
          (state) => state.userId === DEFAULT_USER_ID,
        );
        const changes: TagChange[] = decisions.map(undoneDecision);
        const items = new Set(decisions.map((state) => state.itemId));
        for (const state of tags.filter((one) => one.op === op)) {
          if (state.before === null) {
            const used = await readTagDecisions(tx, { tagIds: [state.tagId] });
            if (used.some((one) => one.op !== op && one.value === "on")) continue;
          }
          const change = undoneTag(state);
          changes.push(change);
          if (change.kind === "update_tag") continue;
          for (const id of await taggedItemIds(tx, DEFAULT_USER_ID, state.tagId)) items.add(id);
        }
        return { changes, decisions, changed: items.size };
      }),

    /** Do not suggest this word again. Making a tag of it is still possible. */
    reject: (name: string) =>
      operate(async (tx) => {
        const word = tagKey(name) ?? name;
        const rejections = (await readTagRejections(tx)).filter(
          (state) => state.userId === DEFAULT_USER_ID,
        );
        const known = rejections.some((state) => state.word === word);
        return {
          changes: known ? [] : [{ kind: "reject_tag", word }],
          rejections,
          changed: 0,
        };
      }),

    /** Take up a word a model suggested: a tag that a model may use from now on. */
    approve: (word: string) =>
      operate(async (_tx, tags) => {
        const known = named(tags, word);
        if (!known) return { changes: [newTag(word, true)], changed: 0 };
        const { tag } = known.value;
        return {
          changes: tag.byModel
            ? []
            : [{ kind: "update_tag", tagId: known.tagId, tag: { ...tag, byModel: true } }],
          changed: 0,
        };
      }),
  };
}

function countItems(changes: TagChange[]): number {
  return new Set(changes.flatMap((change) => ("itemId" in change ? [change.itemId] : []))).size;
}
