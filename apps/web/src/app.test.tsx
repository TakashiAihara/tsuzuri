import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { ItemSummary, Source } from "@tsuzuri/api";

import { createFakeDaemon } from "./testing/daemon.ts";
import { installDom } from "./testing/dom.ts";

/** Reading from the keyboard, through the whole UI and against a daemon in memory. */

const id = (n: number) => n.toString(16).padStart(64, "0");
const source = (name: string, labels: string[]) =>
  ({ id: name, title: name, url: `https://${name}.example/`, labels, status: "active" }) as Source;
const item = (n: number, feed: string): ItemSummary => ({
  id: id(n),
  url: `https://e.example/${n}`,
  title: `Article ${n}`,
  author: null,
  publishedAt: new Date(Date.UTC(2026, 11, 30) - n * 60_000).toISOString(),
  publishedAtEstimated: false,
  summary: null,
  summarySource: "feed",
  readAt: null,
  starredAt: null,
  sourceIds: [feed],
  imageUrl: null,
  clusterSize: 1,
});

const uninstall = installDom("http://reader.test/ui/");
// After there is a page: these look for one as they load.
const testing = await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { RouterProvider } = await import("@tanstack/react-router");
const { queryClient } = await import("./data/queries.ts");
const { createAppRouter } = await import("./router.tsx");

/** The UI as a browser tab would open it. */
const visit = (path: string) => {
  queryClient.clear();
  localStorage.clear();
  history.pushState(null, "", path);
  testing.render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={createAppRouter()} />
    </QueryClientProvider>,
  );
};

let daemon: ReturnType<typeof createFakeDaemon>;
const realFetch = globalThis.fetch;

afterAll(() => {
  globalThis.fetch = realFetch;
  uninstall();
});

beforeEach(() => {
  daemon = createFakeDaemon({
    sources: [source("blog", ["Tech"]), source("wire", ["News"]), source("loose", [])],
    items: Array.from({ length: 60 }, (_, n) => item(n, n % 2 === 0 ? "blog" : "wire")),
  });
  globalThis.fetch = daemon.fetch as typeof fetch;
});

const press = async (key: string, init: KeyboardEventInit = {}) => {
  const code = /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key === " " ? "Space" : key;
  await testing.act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, ...init }));
    await Bun.sleep(0);
  });
};
const shows = (text: string) => testing.screen.findByText(text);
const openArticle = () => document.querySelector("[data-open]")?.getAttribute("data-item") ?? null;
const eventually = (check: () => void) => testing.waitFor(check);

describe("reading from the keyboard", () => {
  test("J opens one article after another, and each is read by then", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("j");
    await shows("Body of Article 0");
    await press("j");
    await shows("Body of Article 1");
    expect(testing.screen.queryByText("Body of Article 0")).toBeNull();
    await press("k");
    await shows("Body of Article 0");
    await eventually(() =>
      expect(daemon.changes.map((change) => change.path)).toEqual([
        `/items/${id(0)}/state`,
        `/items/${id(1)}/state`,
      ]),
    );
    // Read, and still there to go back to.
    expect(testing.screen.getByText("Article 1")).toBeDefined();
  });

  test("keys pressed faster than the page follows all count", async () => {
    visit("/ui/");
    await shows("Article 0");
    await testing.act(async () => {
      for (let n = 0; n < 4; n++) {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", code: "KeyJ" }));
      }
    });
    await shows("Body of Article 3");
    await testing.act(async () => {
      history.back();
      await Bun.sleep(20);
    });
    expect(openArticle()).toBeNull();
    expect(location.pathname).toBe("/ui/");
  });

  test("goes on into the next page of a long list", async () => {
    visit("/ui/");
    await shows("Article 0");
    for (let n = 0; n < 53; n++) await press("j");
    await eventually(() => expect(openArticle()).toBe(id(52)));
  });

  test("N moves without opening, and O opens there", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("n");
    expect(openArticle()).toBeNull();
    expect(daemon.changes).toEqual([]);
    await press("o");
    await shows("Body of Article 1");
    await press("o");
    await eventually(() => expect(openArticle()).toBeNull());
  });

  test("M and F mark the article the keys are on", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("f");
    await press("m");
    await eventually(() =>
      expect(daemon.changes.map((change) => change.body)).toEqual([
        { starred: true },
        { read: true },
      ]),
    );
    expect(daemon.items[0]?.starredAt).not.toBeNull();
  });

  test("Back closes the article, however many were read", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("j");
    await press("j");
    await press("j");
    await eventually(() => expect(openArticle()).toBe(id(2)));
    await testing.act(async () => {
      history.back();
      await Bun.sleep(20);
    });
    expect(openArticle()).toBeNull();
    expect(location.pathname).toBe("/ui/");
  });

  test("a key typed into the search box is text", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("/");
    const box = await testing.screen.findByRole("searchbox");
    await testing.act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "j", code: "KeyJ", bubbles: true }));
    });
    expect(openArticle()).toBeNull();
    expect(location.pathname).toBe("/ui/search");
  });
});

describe("marking a whole list", () => {
  test("Shift+A marks the label read as it was shown, and Z takes it back", async () => {
    visit("/ui/label/Tech");
    await shows("Article 0");
    await press("A", { shiftKey: true });
    await shows("Nothing unread here.");
    expect(daemon.changes).toEqual([
      {
        path: "/items/state",
        body: { read: true, until: "2026-12-31T00:00:00.000000Z", label: "Tech" },
      },
    ]);
    expect(daemon.items.filter((entry) => entry.readAt)).toHaveLength(30);

    await press("z");
    await shows("Article 0");
    expect(daemon.items.filter((entry) => entry.readAt)).toHaveLength(0);
  });

  test("a finished list leads on to the next one with something unread", async () => {
    visit("/ui/label/Tech");
    await shows("Article 0");
    await press("A", { shiftKey: true });
    await shows("Nothing unread here.");
    await eventually(() => expect(testing.screen.getByText(/Read on in News/)).toBeDefined());
    await press("j");
    await shows("Article 1");
    expect(location.pathname).toBe("/ui/label/News");
  });

  test("Shift+M marks what is below, in the order the list is in", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("n");
    await press("M", { shiftKey: true });
    await eventually(() =>
      expect(daemon.changes.at(-1)?.body).toEqual({
        read: true,
        until: "2026-12-31T00:00:00.000000Z",
        olderThan: id(1),
      }),
    );
  });
});

test("what cannot be saved is shown as it was, and said", async () => {
  visit("/ui/");
  await shows("Article 0");
  daemon.fail(true);
  await press("n");
  await press("f");
  await shows("Not saved, and shown as before: the disk is full");
  expect(testing.screen.queryByRole("button", { name: "Remove star" })).toBeNull();
});

test("an article that was open when the page is loaded again is still open", async () => {
  const read = daemon.items[3] as ItemSummary;
  read.readAt = "2026-12-30T00:00:00.000Z";
  visit(`/ui/?item=${read.id}`);
  await shows("Body of Article 3");
});

test("a search reads like a list", async () => {
  visit("/ui/search?q=Article%205");
  await shows("Article 5");
  await press("j");
  await shows("Body of Article 5");
  await press("j");
  await shows("Body of Article 50");
  expect(location.search).toContain("q=Article+5");
});
