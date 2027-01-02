import { sha256 } from "@tsuzuri/core";
import { z } from "zod";

import { readParquet, type Schema, writeParquet } from "./parquet.ts";
import type { Storage } from "./storage.ts";

/**
 * What the models made of the articles, in storage (docs/parquet-schema.md).
 *
 * Unlike an event, a row here is nobody's word: what is lost can be made again,
 * for the price of asking a model. So it is written in batches, some time after
 * it was made, and the newest row about the same thing counts.
 *
 * Nothing in storage is ever taken out. What somebody throws away is written
 * down instead, as a row without an item: everything older from the same model
 * is void.
 */

/** Version of the schemas in this file. */
export const DERIVED_SCHEMA_VERSION = 1;

export const ENRICHMENT_SCHEMA: Schema = {
  item_id: "STRING",
  kind: "STRING",
  model: "STRING",
  prompt_version: "STRING",
  // JSON in a STRING column, like `raw` in the item schema.
  content: "STRING",
  created_at: "TIMESTAMP",
  schema_version: "INT32",
};

export const ITEM_TAG_SCHEMA: Schema = {
  item_id: "STRING",
  tag: "STRING",
  created_at: "TIMESTAMP",
  schema_version: "INT32",
};

export const EMBEDDING_SCHEMA: Schema = {
  item_id: "STRING",
  provider: "STRING",
  model: "STRING",
  embedding: "FLOATS",
  created_at: "TIMESTAMP",
  schema_version: "INT32",
};

/** One answer of a chat model about one article. */
export type StoredEnrichment = {
  itemId: string;
  kind: string;
  model: string;
  promptVersion: string;
  content: unknown;
  createdAt: Date;
};
/** A tag that a model attached to an article. */
export type StoredItemTag = { itemId: string; tagId: string; createdAt: Date };
export type StoredEmbedding = { itemId: string; embedding: number[]; createdAt: Date };

/** What a model and prompt answered up to then does not count any more. */
export type DiscardedEnrichments = { model: string; promptVersion: string; at: Date };

/** Two embeddings can be compared when all three are the same. */
export type EmbeddingSpace = { provider: string; model: string; dimensions: number };

const PREFIX = "derived/";
const ENRICHMENTS = `${PREFIX}enrichments/`;
const ITEM_TAGS = `${PREFIX}item-tags/`;

/** An object that is there, and that no reader of this version can make sense of. */
export class UnreadableObjectError extends Error {}

const common = { created_at: z.date(), schema_version: z.literal(DERIVED_SCHEMA_VERSION) };
const itemIdSchema = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters");
const answered = { model: z.string().min(1), prompt_version: z.string().min(1) };
const enrichmentRowSchema = z.union([
  z.object({
    ...common,
    ...answered,
    item_id: itemIdSchema,
    kind: z.string().min(1),
    content: z.string(),
  }),
  z.object({ ...common, ...answered, item_id: z.null() }),
]);
const itemTagRowSchema = z.object({ ...common, item_id: itemIdSchema, tag: z.guid() });
const embeddingRowSchema = z.union([
  z.object({ ...common, item_id: itemIdSchema, embedding: z.array(z.number()) }),
  z.object({ ...common, item_id: z.null() }),
]);

/** The objects there are, oldest first, without opening any. */
export type DerivedKeys = { enrichments: string[]; itemTags: string[]; embeddings: string[] };

export async function listDerived(storage: Storage): Promise<DerivedKeys> {
  const keys = (await storage.list(PREFIX)).filter((key) => key.endsWith(".parquet")).toSorted();
  const under = (prefix: string) => keys.filter((key) => key.startsWith(prefix));
  return {
    enrichments: under(ENRICHMENTS),
    itemTags: under(ITEM_TAGS),
    embeddings: under(`${PREFIX}embeddings/`),
  };
}

/**
 * Where the embeddings of one space are. A name such as `@cf/baai/bge-m3` is no
 * part of a key, so what cannot be in one is replaced, and the hash tells apart
 * what then looks the same.
 */
export function embeddingsPrefix({ provider, model, dimensions }: EmbeddingSpace): string {
  const name = model.replace(/[^A-Za-z0-9._=-]+/g, "-").replace(/^[-.]+/, "");
  const hash = sha256(JSON.stringify([provider, model, dimensions])).slice(0, 8);
  return `${PREFIX}embeddings/${name.slice(0, 100)}-${dimensions}-${hash}/`;
}

/** Write one batch as one object. Returns its key. */
export async function writeEnrichments(
  storage: Storage,
  rows: readonly StoredEnrichment[],
  writtenAt: Date,
): Promise<string> {
  return putBatch(
    storage,
    ENRICHMENTS,
    rows.map((row) => ({
      item_id: row.itemId,
      kind: row.kind,
      model: row.model,
      prompt_version: row.promptVersion,
      content: JSON.stringify(row.content),
      created_at: row.createdAt,
    })),
    ENRICHMENT_SCHEMA,
    writtenAt,
  );
}

export async function discardEnrichments(
  storage: Storage,
  discarded: readonly DiscardedEnrichments[],
  writtenAt: Date,
): Promise<string> {
  return putBatch(
    storage,
    ENRICHMENTS,
    discarded.map(({ model, promptVersion, at }) => ({
      model,
      prompt_version: promptVersion,
      created_at: at,
    })),
    ENRICHMENT_SCHEMA,
    writtenAt,
  );
}

export async function readEnrichments(
  storage: Storage,
  key: string,
): Promise<{ rows: StoredEnrichment[]; discarded: DiscardedEnrichments[] }> {
  return readObject(storage, key, (raw) => {
    const rows: StoredEnrichment[] = [];
    const discarded: DiscardedEnrichments[] = [];
    for (const one of raw) {
      const row = enrichmentRowSchema.parse(one);
      const { model, prompt_version: promptVersion, created_at: at } = row;
      if (row.item_id === null) discarded.push({ model, promptVersion, at });
      else {
        const content: unknown = JSON.parse(row.content);
        rows.push({
          itemId: row.item_id,
          kind: row.kind,
          model,
          promptVersion,
          content,
          createdAt: at,
        });
      }
    }
    return { rows, discarded };
  });
}

export async function writeItemTags(
  storage: Storage,
  rows: readonly StoredItemTag[],
  writtenAt: Date,
): Promise<string> {
  return putBatch(
    storage,
    ITEM_TAGS,
    rows.map(({ itemId, tagId, createdAt }) => ({
      item_id: itemId,
      tag: tagId,
      created_at: createdAt,
    })),
    ITEM_TAG_SCHEMA,
    writtenAt,
  );
}

export async function readItemTags(storage: Storage, key: string): Promise<StoredItemTag[]> {
  return readObject(storage, key, (raw) =>
    raw.map((one) => {
      const row = itemTagRowSchema.parse(one);
      return { itemId: row.item_id, tagId: row.tag, createdAt: row.created_at };
    }),
  );
}

export async function writeEmbeddings(
  storage: Storage,
  space: EmbeddingSpace,
  rows: readonly StoredEmbedding[],
  writtenAt: Date,
): Promise<string> {
  for (const { itemId, embedding } of rows) {
    if (embedding.length !== space.dimensions) {
      throw new Error(
        `the embedding of ${itemId} has ${embedding.length} dimensions, not ${space.dimensions}`,
      );
    }
  }
  return putBatch(
    storage,
    embeddingsPrefix(space),
    rows.map(({ itemId, embedding, createdAt }) => ({
      item_id: itemId,
      provider: space.provider,
      model: space.model,
      embedding,
      created_at: createdAt,
    })),
    EMBEDDING_SCHEMA,
    writtenAt,
  );
}

export async function discardEmbeddings(
  storage: Storage,
  space: EmbeddingSpace,
  writtenAt: Date,
): Promise<string> {
  const { provider, model } = space;
  return putBatch(
    storage,
    embeddingsPrefix(space),
    [{ provider, model, created_at: writtenAt }],
    EMBEDDING_SCHEMA,
    writtenAt,
  );
}

/** `discardedAt` is the last time that what was there before was thrown away. */
export async function readEmbeddings(
  storage: Storage,
  key: string,
  dimensions: number,
): Promise<{ rows: StoredEmbedding[]; discardedAt: Date | null }> {
  return readObject(storage, key, (raw) => {
    const rows: StoredEmbedding[] = [];
    let discardedAt: Date | null = null;
    for (const one of raw) {
      const row = embeddingRowSchema.parse(one);
      if (row.item_id === null) {
        if (discardedAt === null || row.created_at > discardedAt) discardedAt = row.created_at;
        continue;
      }
      if (row.embedding.length !== dimensions) {
        throw new Error(`${row.embedding.length} dimensions, not ${dimensions}`);
      }
      rows.push({ itemId: row.item_id, embedding: row.embedding, createdAt: row.created_at });
    }
    return { rows, discardedAt };
  });
}

async function putBatch(
  storage: Storage,
  prefix: string,
  rows: Record<string, unknown>[],
  schema: Schema,
  writtenAt: Date,
): Promise<string> {
  const iso = writtenAt.toISOString();
  // To the millisecond, unlike the other batches: what an object discards has to
  // come after what was written just before it.
  const stamp = iso.replace(/[-:.]/g, "");
  const key = `${prefix}dt=${iso.slice(0, 10)}/${stamp}-${crypto.randomUUID().slice(0, 8)}.parquet`;
  const versioned = rows.map((row) => ({ ...row, schema_version: DERIVED_SCHEMA_VERSION }));
  await storage.put(key, writeParquet(versioned, schema));
  return key;
}

/** Throws UnreadableObjectError for the object, and what the storage throws for the storage. */
async function readObject<T>(
  storage: Storage,
  key: string,
  parse: (rows: Record<string, unknown>[]) => T,
): Promise<T> {
  const bytes = await storage.get(key);
  try {
    if (bytes === null) throw new Error("object is gone");
    return parse(await readParquet(bytes));
  } catch (error) {
    throw new UnreadableObjectError(
      `cannot read ${storage.locate(key)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
