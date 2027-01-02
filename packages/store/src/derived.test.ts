import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  discardEmbeddings,
  discardEnrichments,
  EMBEDDING_SCHEMA,
  embeddingsPrefix,
  listDerived,
  readEmbeddings,
  readEnrichments,
  readItemTags,
  UnreadableObjectError,
  writeEmbeddings,
  writeEnrichments,
  writeItemTags,
} from "./derived.ts";
import { readParquet } from "./parquet.ts";
import { fileStorage, type Storage } from "./storage.ts";

const [A, B] = ["a".repeat(64), "b".repeat(64)];
const AT = new Date("2026-11-20T10:00:00.123Z");
const SPACE = { provider: "openai-compatible", model: "@cf/baai/bge-m3", dimensions: 3 };

describe("what the models made, in storage", () => {
  let dir: string;
  let storage: Storage;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-derived-"));
    storage = fileStorage(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("answers come back as they were written, and so does what was discarded", async () => {
    const rows = [
      { kind: "summary", content: { summary: "要約 \u0001" } },
      { kind: "tags", content: { tags: ["x"], candidates: [] } },
    ].map((row) => ({ ...row, itemId: A, model: "m", promptVersion: "v1", createdAt: AT }));
    const key = await writeEnrichments(storage, rows, AT);
    expect(key).toMatch(
      /^derived\/enrichments\/dt=2026-11-20\/20261120T100000123Z-[0-9a-f]{8}\.parquet$/,
    );
    expect(await readEnrichments(storage, key)).toEqual({ rows, discarded: [] });

    const discarded = [{ model: "m", promptVersion: "v1", at: AT }];
    const later = await discardEnrichments(storage, discarded, new Date(AT.getTime() + 1));
    expect(await readEnrichments(storage, later)).toEqual({ rows: [], discarded });
    // In the order they were written, which is what makes discarding mean something.
    expect((await listDerived(storage)).enrichments).toEqual([key, later]);
  });

  test("attached tags come back as they were written", async () => {
    const rows = [{ itemId: A, tagId: "22222222-2222-4222-8222-222222222222", createdAt: AT }];
    const key = await writeItemTags(storage, rows, AT);
    expect(await readItemTags(storage, key)).toEqual(rows);
    expect(await listDerived(storage)).toEqual({
      enrichments: [],
      itemTags: [key],
      embeddings: [],
    });
  });

  test("embeddings are lists of numbers under their model", async () => {
    const rows = [
      { itemId: A, embedding: [0.5, -0.25, 1], createdAt: AT },
      { itemId: B, embedding: [0, 2, -1.5], createdAt: AT },
    ];
    const key = await writeEmbeddings(storage, SPACE, rows, AT);
    expect(key).toMatch(
      /^derived\/embeddings\/cf-baai-bge-m3-3-[0-9a-f]{8}\/dt=2026-11-20\/20261120T100000123Z-/,
    );
    expect(await readEmbeddings(storage, key, 3)).toEqual({ rows, discardedAt: null });
    const [row] = await readParquet((await storage.get(key)) as Uint8Array);
    expect(Object.keys(row as object).sort()).toEqual(Object.keys(EMBEDDING_SCHEMA).sort());
    expect(row).toMatchObject({ provider: SPACE.provider, model: SPACE.model });

    const gone = await discardEmbeddings(storage, SPACE, AT);
    expect(await readEmbeddings(storage, gone, 3)).toEqual({ rows: [], discardedAt: AT });
  });

  test("embeddings that cannot be compared are never in one place", () => {
    const places = [
      SPACE,
      { ...SPACE, dimensions: 4 },
      { ...SPACE, provider: "gemini" },
      { ...SPACE, model: "@cf-baai-bge-m3" },
      { ...SPACE, model: "..ＢＧＥ" },
      { ...SPACE, model: "x".repeat(300) },
    ].map(embeddingsPrefix);
    expect(new Set(places).size).toBe(places.length);
    for (const place of places)
      expect(place).toMatch(/^derived\/embeddings\/[\w=-][\w.=-]{0,199}\/$/);
  });

  test("an embedding of another width is not written, and refused where there is one", async () => {
    const row = { itemId: A, embedding: [1, 2], createdAt: AT };
    await expect(writeEmbeddings(storage, SPACE, [row], AT)).rejects.toThrow(/2 dimensions/);
    const key = await writeEmbeddings(storage, { ...SPACE, dimensions: 2 }, [row], AT);
    await expect(readEmbeddings(storage, key, 3)).rejects.toThrow(UnreadableObjectError);
  });

  test("an object that makes no sense is told from a storage that does not answer", async () => {
    const key = "derived/enrichments/dt=2026-11-20/x.parquet";
    await storage.put(key, "not parquet");
    await expect(readEnrichments(storage, key)).rejects.toThrow(/x\.parquet/);
    await expect(readEnrichments(storage, key)).rejects.toThrow(UnreadableObjectError);
    const away = { ...storage, get: async () => Promise.reject(new Error("no route")) };
    const failure = await readEnrichments(away, key).catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(UnreadableObjectError);
  });
});
