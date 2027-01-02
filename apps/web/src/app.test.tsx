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
  tags: [],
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
const shows = (text: string | RegExp) => testing.screen.findByText(text);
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

const isRead = (title: string) =>
  testing.screen.getByText(title).closest("[data-item]")?.textContent?.includes("Unread") === false;
const back = () =>
  testing.act(async () => {
    history.back();
    await Bun.sleep(20);
  });
const slowly = { timeout: 4_000 };

describe("when the daemon is slow or away", () => {
  test("a page that was already on its way does not undo what was read meanwhile", async () => {
    visit("/ui/");
    await shows("Article 0");
    for (let n = 0; n < 39; n++) await press("n");
    const release = daemon.holdLists();
    // Near the end: the next page is asked for.
    await press("n");
    await press("n");
    await press("o");
    await shows("Body of Article 40");
    await press("Escape");
    release();
    await shows("Article 55");
    expect(isRead("Article 40")).toBe(true);
    expect(isRead("Article 41")).toBe(false);
  });

  test("a page that does not come leaves the list and can be asked for again", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("j");
    await press("Escape");
    daemon.failLists(true);
    for (let n = 0; n < 45; n++) await press("n");
    const again = await testing.screen.findByRole("button", { name: "Try again" }, slowly);
    expect(isRead("Article 0")).toBe(true);
    daemon.failLists(false);
    await testing.act(async () => again.click());
    await shows("Article 55");
    expect(isRead("Article 0")).toBe(true);
  });

  test("after two failures an article is as the daemon has it", async () => {
    visit("/ui/");
    await shows("Article 0");
    daemon.fail(true);
    await press("n");
    await press("m");
    await press("m");
    await shows(/Not saved/);
    await eventually(() => expect(daemon.changes).toHaveLength(2));
    await eventually(() => expect(isRead("Article 0")).toBe(false));
  });
});

test("the page moves to the article that was opened, not to the one that was left", async () => {
  const scrolls: string[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element, options) {
    const { block } = options as ScrollIntoViewOptions;
    scrolls.push(`${this.getAttribute("data-item")} ${this.hasAttribute("data-open")} ${block}`);
  };
  try {
    visit("/ui/");
    await shows("Article 0");
    await press("j");
    await shows("Body of Article 0");
    await press("j");
    await shows("Body of Article 1");
    await press("Escape");
    await eventually(() => expect(openArticle()).toBeNull());
    expect(scrolls).toEqual([
      `${id(0)} true start`,
      `${id(1)} true start`,
      `${id(1)} false nearest`,
    ]);
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

test("keys work on an article that is open but not in the list", async () => {
  const read = daemon.items[3] as ItemSummary;
  read.readAt = "2026-12-30T00:00:00.000Z";
  visit(`/ui/?item=${read.id}`);
  await shows("Body of Article 3");
  await press("f");
  await eventually(() => expect(read.starredAt).not.toBeNull());
  await press("m");
  await eventually(() => expect(read.readAt).toBeNull());
  await press("j");
  await shows("Body of Article 0");
});

test("taking back the many leaves alone what was read since", async () => {
  visit("/ui/");
  await shows("Article 0");
  await press("j");
  await press("M", { shiftKey: true });
  await shows(/^Marked/);
  await press("j");
  await shows("Body of Article 1");
  await press("z");
  await shows("Unread again.");
  expect(daemon.items.map((entry) => entry.readAt !== null).slice(0, 4)).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(isRead("Article 0")).toBe(true);
  expect(isRead("Article 2")).toBe(false);
});

test("an article cannot pass for a menu and take the keys away", async () => {
  const hostile = daemon.items[0] as ItemSummary;
  hostile.title = '0</p><div role="dialog" data-own-keys tabindex="0">not a dialog</div><p>';
  visit("/ui/");
  await shows("Article 1");
  await press("j");
  await shows("not a dialog");
  await press("j");
  await shows("Body of Article 1");
});

test("going to a list shows what was added to it since", async () => {
  (daemon.items[5] as ItemSummary).starredAt = "2026-12-30T00:00:00.000Z";
  visit("/ui/?show=starred");
  await shows("Article 5");
  await press("g");
  await press("a");
  await shows("Article 0");
  await press("n");
  await press("f");
  await eventually(() => expect(daemon.items[0]?.starredAt).not.toBeNull());
  await press("g");
  await press("f");
  await eventually(() => expect(location.search).toBe("?show=starred"));
  await shows("Article 0");
  await shows("Article 5");
});

test("the feed's name on an article leads to the feed as it is now", async () => {
  visit("/ui/feed/blog");
  await shows("Article 0");
  await press("j");
  await shows("Body of Article 0");
  const name = () => document.querySelector<HTMLElement>('[data-article] a[href*="/feed/blog"]');
  await testing.act(async () => name()?.click());
  await eventually(() => expect(testing.screen.queryByText("Article 0")).toBeNull());
  await shows("Article 2");
});

test("G A where one already is shows the list anew, and it stays alive", async () => {
  visit("/ui/");
  await shows("Article 0");
  await press("g");
  await press("a");
  await shows("Article 0");
  await press("n");
  await press("f");
  await testing.screen.findByRole("button", { name: "Remove star" });
});

test("a refresh leaves no step behind that Back would do nothing for", async () => {
  visit("/ui/label/Tech");
  await shows("Article 0");
  await press("g");
  await press("a");
  await shows("Article 1");
  await press("j");
  await shows("Body of Article 0");
  await press("r");
  await testing.act(() => Bun.sleep(30));
  expect(openArticle()).toBeNull();
  await back();
  expect(location.pathname).toBe("/ui/label/Tech");
});

test("/ on a search page keeps the question", async () => {
  visit("/ui/search?q=Article%205");
  await shows("Article 5");
  await press("/");
  expect(location.search).toContain("q=Article+5");
  expect(document.activeElement?.getAttribute("type")).toBe("search");
});

test("/ in a label searches the label, and one press widens it to everything", async () => {
  visit("/ui/label/Tech");
  await shows("Article 0");
  await press("/");
  const everywhere = await testing.screen.findByRole("button", { name: "Search everywhere" });
  expect(location.search).toBe("?label=Tech");
  await testing.act(async () => everywhere.click());
  await eventually(() => expect(location.search).toBe(""));
  expect(location.pathname).toBe("/ui/search");
});

test("read to its end, a list says where it goes on, and goes there on another press", async () => {
  daemon.items.splice(3);
  visit("/ui/label/Tech");
  await shows("Article 0");
  await press("j");
  await press("j");
  await shows("Body of Article 2");
  await press("j");
  await shows(/Once more goes on to News/);
  // Held down, it stays.
  await Bun.sleep(320);
  await press("j", { repeat: true });
  expect(location.pathname).toBe("/ui/label/Tech");
  await Bun.sleep(320);
  await press("j");
  await shows("Article 1");
  expect(location.pathname).toBe("/ui/label/News");
});

describe("what comes late does not change where the reader went meanwhile", () => {
  test("a page of a list that was left opens nothing", async () => {
    visit("/ui/");
    await shows("Article 0");
    for (let n = 0; n < 37; n++) await press("n");
    const release = daemon.holdLists();
    for (let n = 0; n < 14; n++) await press("n");
    await press("j");
    await testing.act(async () => testing.screen.getByRole("link", { name: /^News/ }).click());
    release();
    await eventually(() => expect(location.pathname).toBe("/ui/label/News"));
    await shows("Article 1");
    await testing.act(() => Bun.sleep(30));
    expect(openArticle()).toBeNull();
    expect(daemon.changes).toEqual([]);
  });

  test("a list marked read closes nothing in the next one, and can still be taken back", async () => {
    visit("/ui/label/Tech");
    await shows("Article 0");
    const release = daemon.holdChanges();
    await press("A", { shiftKey: true });
    await testing.act(async () => testing.screen.getByRole("link", { name: /^News/ }).click());
    await shows("Article 1");
    await press("j");
    await shows("Body of Article 1");
    await testing.act(async () => release());
    await shows(/^Marked 30/);
    expect(openArticle()).toBe(id(1));

    await press("g");
    await press("a");
    await shows("Article 3");
    await press("z");
    await shows("Article 0");
  });
});

describe("Back", () => {
  test("after Forward into an article, closing it is a step back again", async () => {
    visit("/ui/label/Tech");
    await shows("Article 0");
    await press("g");
    await press("a");
    await shows("Article 1");
    await press("j");
    await shows("Body of Article 0");
    await press("Escape");
    await eventually(() => expect(openArticle()).toBeNull());
    await testing.act(async () => {
      history.forward();
      await Bun.sleep(20);
    });
    await shows("Body of Article 0");
    await press("Escape");
    await eventually(() => expect(openArticle()).toBeNull());
    await back();
    expect(location.pathname).toBe("/ui/label/Tech");
  });

  test("an article opened while the one before is closing is one step", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("j");
    await shows("Body of Article 0");
    await testing.act(async () => {
      for (const [key, code] of [
        ["Escape", "Escape"],
        ["j", "KeyJ"],
      ] as const) {
        window.dispatchEvent(new KeyboardEvent("keydown", { key, code }));
      }
      await Bun.sleep(20);
    });
    await shows("Body of Article 1");
    await press("Escape");
    await eventually(() => expect(openArticle()).toBeNull());
    expect(location.search).toBe("");
  });
});

test("a mark right after a step is for the article that was stepped to", async () => {
  visit("/ui/");
  await shows("Article 0");
  await press("j");
  await shows("Body of Article 0");
  await testing.act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", code: "KeyJ" }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF" }));
  });
  await eventually(() => expect(daemon.items[1]?.starredAt).not.toBeNull());
  expect(daemon.items[0]?.starredAt).toBeNull();
});

test("marks pressed faster than the page follows take each other back", async () => {
  visit("/ui/");
  await shows("Article 0");
  await testing.act(async () => {
    for (const key of ["j", "m", "f", "f"]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}` }));
    }
  });
  await eventually(() =>
    expect(daemon.changes.map((change) => change.body)).toEqual([
      { read: true },
      { read: false },
      { starred: true },
      { starred: false },
    ]),
  );
});

test("a starred list is by date, whatever order everything else has", async () => {
  (daemon.items[1] as ItemSummary).starredAt = "2026-12-30T00:00:00.000Z";
  visit("/ui/?show=starred");
  const { views } = await import("./data/settings.ts");
  await testing.act(async () => views.set({ all: { sort: "score" } }));
  await shows("Article 1");
  // By interest there are no days to head.
  expect(testing.screen.getAllByRole("heading", { level: 2 }).length).toBeGreaterThan(2);
  await testing.act(async () => views.set({}));
});

test("an article opened while its list is being marked read stays open", async () => {
  visit("/ui/");
  await shows("Article 0");
  const release = daemon.holdChanges();
  await press("A", { shiftKey: true });
  await press("j");
  await shows("Body of Article 0");
  await testing.act(async () => release());
  await shows(/^Marked/);
  expect(openArticle()).toBe(id(0));
});

test("an article stays open when the search around it is widened", async () => {
  visit(`/ui/search?q=Article%205&label=Tech&item=${id(3)}`);
  await shows("Body of Article 3");
});

test("taking back the many marks the story of what was opened since again", async () => {
  visit("/ui/");
  await shows("Article 0");
  await press("n");
  await press("n");
  await press("M", { shiftKey: true });
  await shows(/^Marked/);
  await press("n");
  await press("o");
  await shows("Body of Article 2");
  await press("z");
  await shows("Unread again.");
  expect(daemon.changes.at(-1)).toEqual({ path: `/items/${id(2)}/state`, body: { read: true } });
});

test("nothing is above an article that is not among the results", async () => {
  visit(`/ui/search?q=Article%205&item=${id(3)}`);
  await shows("Body of Article 3");
  await shows("Article 50");
  await press("m", { ctrlKey: true });
  await shows("Nothing to mark.");
  expect(daemon.items.filter((entry) => entry.readAt)).toHaveLength(0);
});

test("new articles are offered in the order that has them on top, and in no other", async () => {
  visit("/ui/");
  await shows("Article 0");
  daemon.items.unshift({ ...item(-5, "blog"), id: id(99), title: "Article just in" });
  await testing.act(() => queryClient.invalidateQueries({ queryKey: ["newest"] }));
  await testing.screen.findByRole("button", { name: "New articles" });
  const { views } = await import("./data/settings.ts");
  await testing.act(async () => views.set({ all: { sort: "oldest" } }));
  await eventually(() =>
    expect(testing.screen.queryByRole("button", { name: "New articles" })).toBeNull(),
  );
  await testing.act(async () => views.set({}));
});

test("a story that is read is read in every report of it on the page", async () => {
  (daemon.items[4] as ItemSummary).title = "Article 1";
  visit("/ui/");
  await shows("Article 0");
  await press("n");
  await press("n");
  await press("m");
  await eventually(() =>
    expect(
      testing.screen
        .getAllByText("Article 1")
        .map((title) => title.closest("[data-item]")?.textContent?.includes("Unread")),
    ).toEqual([false, false]),
  );
});

test("on a narrow screen the keys for the subscriptions bring them out", async () => {
  const wide = window.matchMedia;
  window.matchMedia = ((query: string) => ({ ...wide(query), matches: false })) as typeof wide;
  try {
    visit("/ui/");
    await shows("Article 0");
    await press("J", { shiftKey: true });
    await testing.screen.findByRole("dialog");
    await press("J", { shiftKey: true });
    // The keys of the list rest meanwhile.
    await press("j");
    expect(openArticle()).toBeNull();
    await press("O", { shiftKey: true });
    await eventually(() => expect(testing.screen.queryByRole("dialog")).toBeNull());
    expect(location.pathname).toBe("/ui/label/News");
  } finally {
    window.matchMedia = wide;
  }
});

test("the starred list of a label is at the label", async () => {
  visit("/ui/label/Tech?show=starred");
  await shows("Nothing starred here.");
  const at = document.querySelector("nav [aria-current=page]");
  expect(at?.textContent).toContain("Tech");
});

test("a card is its picture, and has the first lines where there is none", async () => {
  Object.assign(daemon.items[0] as ItemSummary, {
    summary: "Lines of 0",
    imageUrl: "https://e.example/0.jpg",
  });
  Object.assign(daemon.items[1] as ItemSummary, { summary: "Lines of 1" });
  visit("/ui/");
  await shows("Article 0");
  await press("4");
  await shows("Lines of 1");
  expect(testing.screen.queryByText("Lines of 0")).toBeNull();
  const picture = document.querySelector('img[src="https://e.example/0.jpg"]') as HTMLElement;
  // It may be gone from where it was.
  testing.fireEvent.error(picture);
  await shows("Lines of 0");
});
