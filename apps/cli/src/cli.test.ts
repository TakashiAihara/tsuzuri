import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubscriptionEvent } from "@tsuzuri/core";
import { appendSubscriptionEvents, fileStorage } from "@tsuzuri/store";

/**
 * The CLI, run as a process against a stub daemon.
 *
 * It had no tests at all, and that let a real defect ship: the search command
 * kept its own tag-stripping instead of the shared decoder, so a title
 * containing "&" printed as "&amp;". Unit tests could not have caught it —
 * importing the entry point runs `program.parseAsync` — so this drives the
 * binary the way a person does.
 */

let searchResponse: unknown = { mode: "text-only", results: [] };
let itemsResponse: unknown = { items: [] };
/** What the CLI last sent, so a test can assert on the request as well as the output. */
let lastItemsQuery: URLSearchParams | null = null;
let lastStateBody: unknown = null;
let enrichResponse: unknown = {
  items: 3,
  summarised: 3,
  tagged: 0,
  translated: 0,
  failed: 0,
  bounded: false,
  error: null,
  forceBefore: null,
};
let suggestionsResponse: unknown = { suggestions: [] };
const rust = {
  id: "7d9f3c1e-0000-4000-8000-000000000001",
  name: "Rust",
  byModel: false,
  createdAt: "2026-11-01T00:00:00.000Z",
  items: 42,
  unread: 3,
};
const go = { ...rust, id: "7d9f3c1e-0000-4000-8000-000000000002", name: "Go", unread: 0 };
const OPERATION = "0b8f4a52-0000-4000-8000-000000000009";
const AS_OF = "2026-12-01T00:00:00.123456Z";
let rebuildResponse: unknown = {
  objects: 0,
  inserted: 0,
  linked: 0,
  rejected: 0,
  stoppedAt: null,
};
let translateResponse: unknown = { itemId: "aa11", lang: "Japanese", text: "", cached: false };
let showResponse: unknown = {
  item: null,
  enrichment: { summary: null, summarySource: "feed", translation: null },
  tags: [],
};
const source = {
  id: "11111111-1111-4111-8111-111111111111",
  url: "https://a.example/feed",
  title: "A",
  status: "active",
  labels: ["news", "技術"],
  consecutiveFailures: 0,
  lastSuccessAt: null,
  config: { fields: { title: { from: ["a", "b"] } } },
};
let importResponse: unknown = { imported: 0, skipped: 0, relabelled: 0, rejected: [], sources: [] };
/** Every path the stub was asked for, with the body it was given. */
const requests: { path: string; method: string; body: unknown }[] = [];

const daemon = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const body = ["POST", "PUT", "PATCH"].includes(request.method)
      ? await request.json().catch(() => undefined)
      : undefined;
    requests.push({ path: url.pathname, method: request.method, body });

    if (url.pathname === "/sources/import-opml") return Response.json(importResponse);
    if (url.pathname === "/sources/export-opml") {
      return new Response("<opml>\n</opml>\n", { headers: { "content-type": "text/x-opml" } });
    }
    if (url.pathname === "/sources/preview") {
      return Response.json({
        items: [
          {
            url: "https://a.example/1",
            title: "One",
            author: null,
            publishedAt: "2026-12-31T00:00:00.000Z",
            publishedAtEstimated: true,
            summary: null,
            imageUrl: "https://a.example/1.png",
            contentHtml: null,
          },
        ],
      });
    }
    if (url.pathname === "/sources") {
      return request.method === "GET"
        ? Response.json({ sources: [source] })
        : Response.json({ source }, { status: 201 });
    }
    if (url.pathname === `/sources/${source.id}`) return Response.json({ source });
    if (url.pathname === "/search") return Response.json(searchResponse);
    if (url.pathname === "/items") {
      lastItemsQuery = url.searchParams;
      return Response.json(itemsResponse);
    }
    if (url.pathname.endsWith("/state")) {
      lastStateBody = body;
      return Response.json({ state: {} });
    }
    if (url.pathname === "/enrich") return Response.json(enrichResponse);
    if (url.pathname === "/enrich/prune") return Response.json({ pruned: 4 });
    if (url.pathname === "/rebuild") return Response.json(rebuildResponse);
    if (url.pathname === "/tags/suggestions") return Response.json(suggestionsResponse);
    if (/^\/tags\/suggestions\/[^/]+\/(approve|reject)$/.test(url.pathname)) {
      const [, , , slug, decision] = url.pathname.split("/");
      return Response.json({
        suggestion: { slug, status: decision === "approve" ? "approved" : "rejected" },
      });
    }
    if (url.pathname === "/tags" && request.method === "GET") {
      return Response.json({ tags: [go, rust] });
    }
    if (url.pathname === "/items/find") return Response.json({ count: 42, ids: [] });
    if (/^\/(tags|items\/tags|tag-ops)(\/|$)/.test(url.pathname)) {
      return Response.json({ op: OPERATION, changed: 2 });
    }
    if (url.pathname.endsWith("/translate")) return Response.json(translateResponse);
    if (url.pathname.startsWith("/items/")) return Response.json(showResponse);
    return Response.json({ error: "no stub" }, { status: 404 });
  },
});

afterAll(() => {
  daemon.stop(true);
});

const lastRequest = (path: string) => requests.filter((entry) => entry.path === path).at(-1);

async function run(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(["bun", "run", `${import.meta.dir}/index.ts`, ...args], {
    env: { ...process.env, TSUZURI_ENDPOINT: `http://127.0.0.1:${daemon.port}`, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { stdout, stderr, code: await proc.exited };
}

test("asks for another token once when the first is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsuzuri-cli-token-"));
  const seen: (string | null)[] = [];
  let accepted = "Bearer xx";
  const guard = Bun.serve({
    port: 0,
    fetch(request) {
      const token = request.headers.get("authorization");
      seen.push(token);
      return token === accepted
        ? Response.json({ sources: [source] })
        : Response.json({ error: "who are you" }, { status: 401 });
    },
  });
  // Prints x, then xx, then xxx.
  const env = {
    TSUZURI_ENDPOINT: `http://127.0.0.1:${guard.port}`,
    TSUZURI_TOKEN_COMMAND: `printf x >> ${join(dir, "token")}; cat ${join(dir, "token")}`,
  };
  try {
    const { stdout, code } = await run(["--json", "feed", "list"], env);
    expect(seen).toEqual(["Bearer x", "Bearer xx"]);
    expect(stdout).toContain(source.url);
    expect(code).toBe(0);

    accepted = "nobody";
    const refused = await run(["feed", "list"], env);
    expect(seen).toHaveLength(4);
    expect(refused.stderr).toContain("request failed (401)");
    expect(refused.code).toBe(1);

    await run(["feed", "list"], { ...env, TSUZURI_TOKEN_COMMAND: "" });
    expect(seen).toHaveLength(5);
  } finally {
    guard.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

const hit = (overrides: Record<string, unknown> = {}) => ({
  id: `aa11bb22${"0".repeat(56)}`,
  url: "https://example.com/a",
  title: "Rust 1.90 released & shipped",
  publishedAt: new Date().toISOString(),
  summary: null,
  snippet: 'Rust 1.90 released &amp; shipped. The <span class="keyword">borrow</span> checker.',
  rrf: 0.016,
  textRank: 1,
  vectorRank: null,
  ...overrides,
});

const article = (overrides: Record<string, unknown> = {}) => ({
  id: `aa11bb22${"0".repeat(56)}`,
  url: "https://example.com/a",
  canonicalUrl: "https://example.com/a",
  title: "Rust 1.90 released",
  author: "nobody",
  guid: null,
  publishedAt: new Date().toISOString(),
  publishedAtEstimated: false,
  contentHtml: null,
  summary: "The feed's own summary.",
  searchText: "The body, as stored.",
  rawHtmlKey: null,
  fetchedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
  ...overrides,
});

describe("tsuzuri search", () => {
  test("decodes entities and strips highlight markup in the snippet", async () => {
    // The defect this file exists for: "&amp;" reached the terminal verbatim.
    searchResponse = { mode: "text-only", results: [hit()] };
    const { stdout, code } = await run(["search", "Rust"]);
    expect(code).toBe(0);
    expect(stdout).toContain("Rust 1.90 released & shipped. The borrow checker.");
    expect(stdout).not.toContain("&amp;");
    expect(stdout).not.toContain("<span");
  });

  test("prints an abbreviated id and the title on the first line", async () => {
    searchResponse = { mode: "text-only", results: [hit()] };
    const { stdout } = await run(["search", "Rust"]);
    expect(stdout).toContain("aa11bb22");
    expect(stdout).toContain("Rust 1.90 released & shipped");
  });

  test("says why a search was text-only, on stderr", async () => {
    // Data on stdout, everything else on stderr, so output can be piped.
    searchResponse = {
      mode: "text-only",
      reason: "no embedding model is configured",
      results: [hit()],
    };
    const { stdout, stderr } = await run(["search", "Rust"]);
    expect(stderr).toContain("no embedding model is configured");
    expect(stdout).not.toContain("no embedding model is configured");
  });

  test("--json emits the response verbatim on stdout", async () => {
    searchResponse = { mode: "hybrid", results: [hit()] };
    const { stdout } = await run(["--json", "search", "Rust"]);
    const parsed = JSON.parse(stdout) as { mode: string; results: { snippet: string }[] };
    expect(parsed.mode).toBe("hybrid");
    // Untouched: --json is for scripts, which want what the daemon said.
    expect(parsed.results[0]?.snippet).toContain("<span");
  });

  test("reports no matches rather than printing nothing", async () => {
    searchResponse = { mode: "text-only", results: [] };
    const { stderr } = await run(["search", "nothing"]);
    expect(stderr).toContain("no matches");
  });

  test("survives a hit with no snippet, which vector-only results have", async () => {
    searchResponse = { mode: "hybrid", results: [hit({ snippet: null })] };
    const { stdout, code } = await run(["search", "Rust"]);
    expect(code).toBe(0);
    expect(stdout).toContain("Rust 1.90 released & shipped");
  });
});

describe("read and mark with duplicate clustering", () => {
  const row = (id: string, title: string, clusterSize: number) => ({
    id: `${id}${"0".repeat(64 - id.length)}`,
    url: `https://e.com/${id}`,
    title,
    author: null,
    publishedAt: new Date().toISOString(),
    publishedAtEstimated: false,
    summary: null,
    readAt: null,
    starredAt: null,
    clusterSize,
  });

  test("a collapsed row says how many other reports it stands for", async () => {
    itemsResponse = {
      items: [row("aaaa1111", "Syndicated story", 3), row("bbbb2222", "Only one", 1)],
    };
    const { stdout, code } = await run(["read"]);
    expect(code).toBe(0);
    expect(lastItemsQuery?.has("collapse")).toBe(false);
    expect(stdout).toContain("Syndicated story  +2");
    // A story only one outlet ran carries no count.
    expect(stdout).not.toMatch(/Only one\s+\+/);
  });

  test("--no-collapse asks for every report and shows no count", async () => {
    // Every report is already on screen, so "+2" would read as two more hidden.
    itemsResponse = { items: [row("aaaa1111", "Syndicated story", 3)] };
    const { stdout } = await run(["read", "--no-collapse"]);
    expect(lastItemsQuery?.get("collapse")).toBe("false");
    expect(stdout).toContain("Syndicated story");
    expect(stdout).not.toContain("+2");
  });

  test("mark reads the whole story, and --no-collapse only the report named", async () => {
    await run(["mark", "aaaa1111"]);
    expect(lastStateBody).toEqual({ read: true, scope: "cluster" });

    await run(["mark", "--no-collapse", "aaaa1111"]);
    expect(lastStateBody).toEqual({ read: true, scope: "item" });
  });
});

describe("read by label and starred", () => {
  test("a label is sent as typed, spaces and case included", async () => {
    itemsResponse = { items: [] };
    await run(["read", "--label", "Tech news"]);
    expect(lastItemsQuery?.get("label")).toBe("Tech news");
    expect(lastItemsQuery?.get("unread")).toBe("true");
  });

  test("starred items are asked for whether read or not", async () => {
    itemsResponse = { items: [] };
    const { stderr } = await run(["read", "--starred"]);
    expect(lastItemsQuery?.get("starred")).toBe("true");
    expect(lastItemsQuery?.get("unread")).toBe("false");
    expect(stderr).toContain("nothing starred");
  });
});

describe("enrichment commands", () => {
  test("enrich sends the period it was given, and nothing else", async () => {
    const { code } = await run(["enrich", "--since", "7d"]);
    expect(code).toBe(0);
    expect(lastRequest("/enrich")?.method).toBe("POST");
    expect(lastRequest("/enrich")?.body).toEqual({ since: "7d", force: false });
  });

  test("enrich passes --kind and --force through, and no cutoff on the first call", async () => {
    // --force is what re-runs articles that already have an answer for the
    // current prompt version, which is how a new prompt is compared with the old.
    // No --force-before on the first call: the daemon measures against the
    // request time and answers with the cutoff it used.
    await run(["enrich", "--since", "30d", "--kind", "summary", "--force"]);
    expect(lastRequest("/enrich")?.body).toEqual({
      since: "30d",
      kind: "summary",
      force: true,
    });
  });

  test("enrich sends the cutoff the last run returned when it is given one", async () => {
    await run([
      "enrich",
      "--since",
      "30d",
      "--force",
      "--force-before",
      "2026-10-10T12:00:00.000Z",
    ]);
    expect(lastRequest("/enrich")?.body).toEqual({
      since: "30d",
      force: true,
      forceBefore: "2026-10-10T12:00:00.000Z",
    });
  });

  test("enrich refuses a cutoff with nothing to continue, rather than ignoring it", async () => {
    const before = requests.length;
    const { code, stderr } = await run([
      "enrich",
      "--since",
      "30d",
      "--force-before",
      "2026-10-10T12:00:00.000Z",
    ]);
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/--force-before/);
    expect(requests.length).toBe(before);
  });

  test("enrich refuses to run without a period rather than guessing one", async () => {
    const before = requests.length;
    const { code, stderr } = await run(["enrich"]);
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/since/);
    expect(requests.length).toBe(before);
  });

  test("enrich says when the hourly bound stopped it, and prints the command that continues it", async () => {
    enrichResponse = {
      items: 60,
      summarised: 60,
      tagged: 0,
      translated: 0,
      failed: 0,
      bounded: true,
      error: null,
      forceBefore: "2026-10-10T12:00:00.000Z",
    };
    const { stderr } = await run(["enrich", "--since", "30d", "--force"]);
    // Otherwise a run that did half of what was asked looks like one with
    // nothing left to do -- and running the command as typed would spend the
    // hour again on the sixty articles it has just written.
    expect(stderr).toMatch(
      /tsuzuri enrich --since 30d --force --force-before 2026-10-10T12:00:00\.000Z/,
    );
  });

  test("the printed continuation keeps --kind, so it continues the same rerun", async () => {
    enrichResponse = {
      items: 60,
      summarised: 0,
      tagged: 60,
      translated: 0,
      failed: 0,
      bounded: true,
      error: null,
      forceBefore: "2026-10-10T12:00:00.000Z",
    };
    const { stderr } = await run(["enrich", "--since", "30d", "--kind", "tags", "--force"]);
    expect(stderr).toMatch(
      /tsuzuri enrich --since 30d --kind tags --force --force-before 2026-10-10T12:00:00\.000Z/,
    );
  });

  test("enrich says what stopped a rerun that the model refused", async () => {
    enrichResponse = {
      items: 4,
      summarised: 4,
      tagged: 0,
      translated: 0,
      failed: 0,
      bounded: false,
      error: "chat request failed (401)",
      forceBefore: null,
    };
    const { stderr } = await run(["enrich", "--since", "30d"]);
    expect(stderr).toMatch(/chat request failed \(401\)/);
  });

  test("enrich prune keeps the current combination and says what went", async () => {
    const { code, stderr } = await run(["enrich", "prune", "--keep-current"]);
    expect(code).toBe(0);
    // No body at all: the daemon always keeps the current combinations, and a
    // request saying otherwise is not one that can be made.
    expect(lastRequest("/enrich/prune")?.body).toBeUndefined();
    expect(stderr).toMatch(/pruned 4/);
  });

  test("enrich prune refuses without --keep-current, which would delete everything", async () => {
    const before = requests.length;
    const { code } = await run(["enrich", "prune"]);
    expect(code).not.toBe(0);
    expect(requests.length).toBe(before);
  });

  test("tags review lists candidates with how often they were proposed", async () => {
    const candidate = { id: "1", status: "candidate" };
    suggestionsResponse = {
      suggestions: [
        { ...candidate, slug: "query-planners", label: "query-planners", observations: 7 },
        { ...candidate, slug: "compilers", label: "compilers", observations: 5 },
      ],
    };
    const { stdout, code } = await run(["tags", "review"]);
    expect(code).toBe(0);
    expect(stdout).toContain("compilers");
    expect(stdout).toMatch(/7\s+query-planners/);
  });

  test("tags review says so when nothing is waiting", async () => {
    suggestionsResponse = { suggestions: [] };
    const { stdout, stderr } = await run(["tags", "review"]);
    expect(stderr).toMatch(/nothing waiting/);
    expect(stdout).toBe("");
  });

  test("tags approve and reject post to the suggestion they name", async () => {
    await run(["tags", "approve", "query-planners"]);
    expect(lastRequest("/tags/suggestions/query-planners/approve")?.method).toBe("POST");

    await run(["tags", "reject", "compilers"]);
    expect(lastRequest("/tags/suggestions/compilers/reject")?.method).toBe("POST");
  });

  test("translate prints the body and says when nothing was called", async () => {
    translateResponse = {
      itemId: "aa11bb22",
      lang: "Japanese",
      text: "翻訳された本文",
      cached: true,
    };
    const { stdout, stderr, code } = await run(["translate", "aa11bb22"]);
    expect(code).toBe(0);
    expect(lastRequest("/items/aa11bb22/translate")?.method).toBe("POST");
    expect(stdout).toBe("翻訳された本文\n");
    // Silence here would read as "the model was asked again", which is the
    // difference between a free repeat and a paid one.
    expect(stderr).toMatch(/no call made/);
  });

  test("translate encodes the id, so a slash in one is not a different path", async () => {
    // An unencoded slash makes the daemon look up a different article, or none,
    // and the person is told the article they named does not exist.
    translateResponse = { itemId: "a/b", lang: "Japanese", text: "訳文", cached: false };
    const { code, stderr } = await run(["translate", "a/b"]);
    expect(code).toBe(0);
    expect(lastRequest("/items/a%2Fb/translate")?.method).toBe("POST");
    expect(stderr).toBe("");
  });
});

describe("show", () => {
  test("prints the model's summary, its translation and the tags", async () => {
    // A translation and tags nothing reads is not enrichment, it is cost.
    showResponse = {
      item: article(),
      enrichment: {
        summary: "The model's own summary.",
        summarySource: "model",
        translation: { lang: "Japanese", title: "Rust 1.90 がリリースされました", text: "要約" },
      },
      tags: [
        { id: "1", name: "rust", by: "person" },
        { id: "2", name: "compilers", by: "model" },
      ],
    };
    const { stdout, code } = await run(["show", "aa11bb22"]);
    expect(code).toBe(0);
    expect(stdout).toContain("The model's own summary.");
    expect(stdout).toContain("Rust 1.90 がリリースされました (Japanese)");
    expect(stdout).toContain("要約");
    expect(stdout).toContain("tags: rust, compilers?");
    // The body still comes last: the summary is a decision about whether to
    // read it, not a replacement for it.
    expect(stdout.indexOf("The body, as stored.")).toBeGreaterThan(
      stdout.indexOf("tags: rust, compilers?"),
    );
  });

  test("falls back to the article alone when no model has touched it", async () => {
    // An article no model has answered still carries the feed's summary and
    // says where it came from, rather than an absent block.
    showResponse = {
      item: article(),
      enrichment: { summary: null, summarySource: "feed", translation: null },
      tags: [],
    };
    const { stdout, code } = await run(["show", "aa11bb22"]);
    expect(code).toBe(0);
    expect(stdout).toContain("The feed's own summary.");
    expect(stdout).toContain("The body, as stored.");
  });
});

describe("tags", () => {
  const ID = `aa11bb22${"0".repeat(56)}`;

  test("list shows how much is under each", async () => {
    const { stdout } = await run(["tags", "list"]);
    expect(stdout).toBe("    42  Go\n    42  Rust  (3 unread)\n");
  });

  test("tag puts a name on articles given by the start of their id", async () => {
    showResponse = { item: article(), enrichment: null, tags: [] };
    const { stderr, code } = await run(["tag", "Read later", "aa11bb22"]);
    expect(code).toBe(0);
    expect(lastRequest("/items/tags")?.body).toEqual({
      target: { ids: [ID] },
      add: [{ name: "Read later" }],
    });
    expect(stderr).toContain("put Read later on 2 articles");
    expect(stderr).toContain(`tsuzuri tags undo ${OPERATION}`);
  });

  test("untag takes a tag off by its id, found however it is cased", async () => {
    showResponse = { item: article(), enrichment: null, tags: [] };
    await run(["untag", "rust", "aa11bb22"]);
    expect(lastRequest("/items/tags")?.body).toEqual({
      target: { ids: [ID] },
      remove: [{ id: rust.id }],
    });
  });

  test("a whole search or list is named and not listed", async () => {
    itemsResponse = { items: [], asOf: AS_OF };
    await run(["tag", "x", "--search", "borrow checker", "--label", "Tech"]);
    expect(lastRequest("/items/tags")?.body).toMatchObject({
      target: { search: { q: "borrow checker", label: "Tech" }, until: AS_OF },
    });
    await run(["tag", "x", "--starred"]);
    expect(lastRequest("/items/tags")?.body).toMatchObject({
      target: { list: { show: "starred", collapse: false }, until: AS_OF },
    });
  });

  test("--dry-run only counts", async () => {
    itemsResponse = { items: [], asOf: AS_OF };
    const { stderr } = await run(["tag", "never put", "--all", "--dry-run"]);
    expect(stderr).toContain("42 articles");
    expect(JSON.stringify(lastRequest("/items/tags")?.body)).not.toContain("never put");
  });

  test("refuses to guess which articles are meant", async () => {
    for (const args of [[], ["aa11bb22", "--all"], ["--all", "--starred"], ["--label", "Tech"]]) {
      expect((await run(["tag", "x", ...args])).code).toBe(1);
    }
    expect((await run(["tag", "x", "aa11bb22", "--label", "Tech"])).code).toBe(1);
  });

  test("rename, merge, delete and undo name the tag by its id", async () => {
    await run(["tags", "rename", "rust", "Rust lang"]);
    expect(lastRequest(`/tags/${rust.id}`)).toMatchObject({
      method: "PATCH",
      body: { name: "Rust lang" },
    });
    await run(["tags", "merge", "go", "rust"]);
    expect(lastRequest(`/tags/${go.id}/merge`)?.body).toEqual({ into: rust.id });
    await run(["tags", "delete", "go"]);
    expect(lastRequest(`/tags/${go.id}`)?.method).toBe("DELETE");
    await run(["tags", "undo", OPERATION]);
    expect(lastRequest(`/tag-ops/${OPERATION}/undo`)?.method).toBe("POST");
  });

  test("a tag there is none of is an error", async () => {
    const { stderr, code } = await run(["tags", "delete", "zig"]);
    expect(code).toBe(1);
    expect(stderr).toContain('no tag "zig"');
  });

  test("read --tag asks for everything under it, read or not", async () => {
    itemsResponse = { items: [], asOf: AS_OF };
    const { stderr } = await run(["read", "--tag", "rust"]);
    expect(lastItemsQuery?.get("tag")).toBe(rust.id);
    expect(lastItemsQuery?.get("unread")).toBe("false");
    expect(stderr).toContain("nothing tagged");
  });
});

describe("tsuzuri rebuild", () => {
  // The wording is the CLI's; what is pinned is that each count is printed next
  // to the name of the field it came from, as "7 objects" or "objects 7".
  const counted = (text: string, name: string, n: number) =>
    new RegExp(`(\\b${n}\\s+${name}\\b|\\b${name}[:=]?\\s*${n}\\b)`).test(text);

  test("asks the daemon to rebuild and prints what it applied", async () => {
    rebuildResponse = { objects: 7, inserted: 13, linked: 17, rejected: 3, stoppedAt: null };
    const before = requests.length;

    const { code, stderr } = await run(["rebuild"]);

    expect(code).toBe(0);
    expect(requests.slice(before).map((r) => [r.method, r.path])).toEqual([["POST", "/rebuild"]]);
    for (const [name, n] of [
      ["objects", 7],
      ["inserted", 13],
      ["linked", 17],
      ["rejected", 3],
    ] as const) {
      expect(counted(stderr, name, n), `${name} ${n} in: ${stderr}`).toBe(true);
    }
  });

  test("says nothing about a stop when the run did not stop", async () => {
    rebuildResponse = { objects: 7, inserted: 13, linked: 17, rejected: 3, stoppedAt: null };
    const { code, stdout, stderr } = await run(["rebuild"]);
    expect(code).toBe(0);
    expect(counted(stderr, "objects", 7)).toBe(true);
    expect(`${stdout}${stderr}`).not.toMatch(/stopped/i);
  });

  test("names the object a stopped run waits at, and why", async () => {
    const key = "items/dt=2026-11-08/20261108T010203Z-0badcafe.parquet";
    rebuildResponse = {
      objects: 2,
      inserted: 5,
      linked: 5,
      rejected: 0,
      stoppedAt: { key, error: "cannot read object: object is gone" },
    };

    const { stderr } = await run(["rebuild"]);

    expect(stderr).toContain(key);
    expect(stderr).toContain("cannot read object: object is gone");
    expect(counted(stderr, "objects", 2)).toBe(true);
  });

  test("--json emits the response verbatim on stdout", async () => {
    rebuildResponse = {
      objects: 4,
      inserted: 9,
      linked: 11,
      rejected: 1,
      stoppedAt: { key: "items/dt=2026-11-08/20261108T000000Z-00000001.parquet", error: "boom" },
    };
    const { stdout, code } = await run(["--json", "rebuild"]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(rebuildResponse as Record<string, unknown>);
  });
});

describe("feed", () => {
  const last = () => requests.at(-1);

  test("add sends the labels it was given, and nothing when there are none", async () => {
    await run(["feed", "add", "--label", "news", source.url, "--label", "home lab"]);
    expect(last()).toMatchObject({
      path: "/sources",
      method: "POST",
      body: { url: source.url, labels: ["news", "home lab"] },
    });
    await run(["feed", "add", source.url]);
    expect(last()?.body).toEqual({ url: source.url });
  });

  test("list shows the labels", async () => {
    const { stdout } = await run(["feed", "list"]);
    expect(stdout).toMatch(/A {2}\[news\] {2}\[技術\]$/m);
  });

  test("disable and enable change only that", async () => {
    await run(["feed", "disable", source.id]);
    expect(last()).toEqual({
      path: `/sources/${source.id}`,
      method: "PATCH",
      body: { disabled: true },
    });
    await run(["feed", "enable", source.id]);
    expect(last()?.body).toEqual({ disabled: false });
  });

  test("label adds, and takes off with --remove", async () => {
    const { stderr } = await run(["feed", "label", source.id, "news", "技術"]);
    expect(last()?.body).toEqual({ labels: { add: ["news", "技術"] } });
    expect(stderr).toContain("A: news, 技術");
    await run(["feed", "label", source.id, "news", "--remove"]);
    expect(last()?.body).toEqual({ labels: { remove: ["news"] } });
  });

  test("import says how many known feeds gained labels, when any did", async () => {
    const file = `${import.meta.dir}/cli.test.ts`;
    importResponse = {
      imported: 3,
      skipped: 5,
      relabelled: 2,
      rejected: ["nonsense"],
      sources: [],
    };
    const { stderr } = await run(["feed", "import", file]);
    expect(stderr).toContain("imported 3, skipped 5 already subscribed (2 gained labels)");
    expect(stderr).toContain("not usable, left out: nonsense");
    importResponse = { imported: 3, skipped: 5, relabelled: 0, rejected: [], sources: [] };
    expect((await run(["feed", "import", file])).stderr.trim()).toBe(
      "imported 3, skipped 5 already subscribed",
    );
  });

  test("export writes the file itself to stdout", async () => {
    const { stdout, stderr } = await run(["feed", "export"]);
    expect(stdout).toBe("<opml>\n</opml>\n");
    expect(stderr).toBe("");
  });

  test("a refusal is reported and is not a success", async () => {
    const { stderr, code } = await run(["feed", "rm", "nope"]);
    expect(stderr).toContain("request failed (404)");
    expect(code).toBe(1);
  });
});

describe("feed rules", () => {
  const lastRequest = () => requests.at(-1);
  let dir: string;
  const file = (name: string) => join(dir, name);
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-rules-"));
    await writeFile(
      file("feed.yaml"),
      [
        `url: ${source.url}`,
        "title: From the file",
        "labels: [news]",
        "fields:",
        "  title: media:title",
        "  image: ['media:thumbnail/@url', 'enclosure/@url']",
      ].join("\n"),
    );
    await writeFile(file("other.yaml"), "url: https://b.example/\nfields: { title: a }\n");
    await writeFile(file("page.yaml"), "rows: { type: xpath, each: //li }\n");
    await writeFile(
      file("ignore.yaml"),
      "fetch: { robots: ignore }\nrows: { type: xpath, each: //li }\n",
    );
    await writeFile(file("broken.yaml"), "a: [1\n");
    await writeFile(file("list.yaml"), "- 1\n");
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));
  const config = {
    fields: { title: "media:title", image: ["media:thumbnail/@url", "enclosure/@url"] },
  };

  test("add takes everything from the file, and the flags win", async () => {
    await run(["feed", "add", "--rule", file("feed.yaml")]);
    expect(lastRequest()?.body).toEqual({
      url: source.url,
      kind: "feed",
      config,
      title: "From the file",
      labels: ["news"],
    });
    await run([
      ...["feed", "add", "https://c.example/", "--rule", file("feed.yaml")],
      ...["--title", "Mine", "--label", "x"],
    ]);
    expect(lastRequest()?.body).toMatchObject({
      url: "https://c.example/",
      title: "Mine",
      labels: ["x"],
    });
  });

  test("a rule with rows is for a page, and needs a URL from somewhere", async () => {
    await run(["feed", "add", "https://c.example/", "--rule", file("page.yaml")]);
    expect(lastRequest()?.body).toEqual({
      url: "https://c.example/",
      kind: "rule",
      config: { rows: { type: "xpath", each: "//li" } },
    });
    const before = requests.length;
    const { stderr, code } = await run(["feed", "add", "--rule", file("page.yaml")]);
    expect([code, stderr]).toEqual([2, expect.stringMatching(/has no url/)]);
    expect(requests).toHaveLength(before);
  });

  test("a rule that ignores robots.txt is pointed out, one that does not is not", async () => {
    const add = (name: string) => run(["feed", "add", "https://c.example/", "--rule", file(name)]);
    expect((await add("ignore.yaml")).stderr).toMatch(/whatever its robots\.txt says/);
    expect((await add("page.yaml")).stderr).not.toMatch(/robots/);
  });

  test("preview shows the articles and subscribes to nothing", async () => {
    const { stdout, stderr } = await run(["feed", "preview", "--rule", file("feed.yaml")]);
    expect(lastRequest()).toMatchObject({
      path: "/sources/preview",
      body: { url: source.url, kind: "feed", config },
    });
    expect(stdout).toMatch(/^no date +One\n +url +https:\/\/a\.example\/1\n +image/);
    expect(stderr.trim()).toBe("1 articles");
  });

  test("rule prints what can be given back, replaces, and clears", async () => {
    const { stdout } = await run(["feed", "rule", source.id]);
    await writeFile(file("printed.yaml"), stdout);
    await run(["feed", "rule", source.id, file("printed.yaml")]);
    expect(lastRequest()).toMatchObject({ method: "PATCH", body: { config: source.config } });

    await run(["feed", "rule", source.id, "--clear"]);
    expect(lastRequest()).toMatchObject({ method: "PATCH", body: { config: {} } });
  });

  test("rule refuses a file that is for another page", async () => {
    const { stderr, code } = await run(["feed", "rule", source.id, file("other.yaml")]);
    expect([code, stderr]).toEqual([2, expect.stringMatching(/is for https:\/\/b\.example/)]);
    expect(lastRequest()?.method).toBe("GET");
  });

  test.each(["broken.yaml", "list.yaml", "missing.yaml"])(
    "says so when %s is no rule",
    async (name) => {
      const { stderr, code } = await run(["feed", "add", "--rule", file(name)]);
      expect([code, stderr]).toEqual([2, expect.stringContaining(name)]);
    },
  );
});

describe("collect", () => {
  let hanging = 0;
  const feed = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (request) => {
      if (request.url.endsWith("/hangs")) {
        hanging += 1;
        return new Promise<Response>(() => {});
      }
      return new Response(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><item><title>Post</title>
         <link>https://a.example/1</link></item></channel></rss>`,
        { headers: { "content-type": "application/rss+xml" } },
      );
    },
  });
  afterAll(() => feed.stop(true));

  const recordedAt = new Date("2026-12-01T00:00:00Z");
  const subscribed = (id: string, path: string): SubscriptionEvent => ({
    eventId: id,
    at: recordedAt,
    kind: "subscribe",
    subscription: {
      id,
      userId: "00000000-0000-0000-0000-000000000001",
      kind: "feed",
      url: `http://127.0.0.1:${feed.port}${path}`,
      config: {},
      title: null,
      siteUrl: null,
      fetchIntervalSeconds: 3600,
      disabled: false,
      labels: [],
      createdAt: recordedAt,
    },
  });

  test("fetches into storage without asking the daemon", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tsuzuri-cli-collect-"));
    try {
      const storage = fileStorage(dir);
      await appendSubscriptionEvents(storage, [subscribed(source.id, "/feed.xml")]);
      const env = { TSUZURI_STORAGE: `file://${dir}`, FETCH_ALLOW_PRIVATE_TARGETS: "true" };
      const before = requests.length;

      const first = await run(["collect", "--due"], env);
      expect(first.stderr).toContain("fetched 1 of 1 subscriptions, 1 new items, 0 failed");
      expect(first.code).toBe(0);
      expect(await storage.list("items/")).toHaveLength(1);

      expect((await run(["collect"], env)).stderr).toContain("fetched 0 of 1");
      const all = await run(["--json", "collect", "--all"], env);
      expect(JSON.parse(all.stdout)).toMatchObject({ subscriptions: 1, results: [{ written: 0 }] });
      expect(requests.length).toBe(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("told to stop, it writes what it has, says so and exits at once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tsuzuri-cli-collect-"));
    try {
      const storage = fileStorage(dir);
      const hangs = "22222222-2222-4222-8222-222222222222";
      await appendSubscriptionEvents(storage, [
        subscribed(source.id, "/feed.xml"),
        subscribed(hangs, "/hangs"),
      ]);
      const proc = Bun.spawn(["bun", "run", `${import.meta.dir}/index.ts`, "collect"], {
        env: {
          ...process.env,
          TSUZURI_STORAGE: `file://${dir}`,
          FETCH_ALLOW_PRIVATE_TARGETS: "true",
          // The second feed waits this long for its turn, and nothing after.
          HOST_MIN_INTERVAL_MS: "500",
          FETCH_CONCURRENCY: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      for (let i = 0; i < 1500 && hanging === 0; i += 1) await Bun.sleep(10);
      expect(hanging).toBe(1);

      const stoppedAt = Date.now();
      proc.kill("SIGTERM");
      const stderr = await new Response(proc.stderr).text();

      expect(await proc.exited).toBe(143);
      expect(Date.now() - stoppedAt).toBeLessThan(5000);
      expect(stderr).toContain("stopped early");
      expect(stderr).not.toContain("did not answer");
      expect(stderr).toContain("fetched 1 of 2 subscriptions, 1 new items, 0 failed");
      expect(await storage.list("items/")).toHaveLength(1);
      const state = new TextDecoder().decode(
        (await storage.get("_state/collector.json")) as Uint8Array,
      );
      expect(state).toContain(source.id);
      expect(state).not.toContain(hangs);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("exits when it is done, not when the next request to the host would be due", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tsuzuri-cli-collect-"));
    try {
      await appendSubscriptionEvents(fileStorage(dir), [subscribed(source.id, "/feed.xml")]);
      const startedAt = Date.now();
      const { code } = await run(["collect"], {
        TSUZURI_STORAGE: `file://${dir}`,
        FETCH_ALLOW_PRIVATE_TARGETS: "true",
        HOST_MIN_INTERVAL_MS: "60000",
      });
      expect(code).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(20_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a storage with no subscriptions in it is a failure, not a quiet run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tsuzuri-cli-collect-"));
    try {
      const { stderr, code } = await run(["collect"], { TSUZURI_STORAGE: `file://${dir}` });
      expect(stderr).toContain(dir);
      expect(code).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses to run without a storage, rather than write where nobody reads", async () => {
    const { stderr, code } = await run(["collect"], { TSUZURI_STORAGE: "" });
    expect(stderr).toContain("TSUZURI_STORAGE is not set");
    expect(code).toBe(1);
  });

  test("--due and --all together are refused", async () => {
    const { code } = await run(["collect", "--due", "--all"], { TSUZURI_STORAGE: "" });
    expect(code).toBe(2);
  });
});
