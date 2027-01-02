import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ItemSummary, Source } from "@tsuzuri/api";

import { createFakeDaemon } from "./testing/daemon.ts";
import { installDom } from "./testing/dom.ts";
import { installPictures } from "./testing/pictures.ts";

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
  glanced: false,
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

describe("tags", () => {
  const { act, fireEvent, screen, within } = testing;
  const type = (box: HTMLElement, value: string) =>
    act(async () => {
      fireEvent.change(box, { target: { value } });
    });
  /** Type into the box that is open, and press Enter there. */
  const choose = async (name: string, init: KeyboardEventInit = {}) => {
    const box = await screen.findByRole("combobox");
    // As fingers do it, one letter after the other.
    for (let length = 1; length <= name.length; length++) await type(box, name.slice(0, length));
    await act(async () => {
      fireEvent.keyDown(box, { key: "Enter", code: "Enter", ...init });
      await Bun.sleep(0);
    });
  };
  const namesOn = (n: number) => daemon.items[n]?.tags.map((tag) => tag.name);
  const click = (element: HTMLElement) =>
    act(async () => {
      fireEvent.click(element);
      await Bun.sleep(0);
    });
  const isPicked = (n: number) =>
    screen.getByRole<HTMLInputElement>("checkbox", { name: `Select: Article ${n}` }).checked;
  const tag = (name: string, ...ns: number[]) =>
    daemon.fetch("/items/tags", {
      method: "POST",
      body: JSON.stringify({ target: { ids: ns.map(id) }, add: [{ name }] }),
    });

  test("T makes a tag by its name and puts it on, and Z takes both back", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("t");
    await choose("Read later");
    await shows("Tagged “Read later”");
    expect(namesOn(0)).toEqual(["Read later"]);
    // On the row, and in the sidebar.
    await eventually(() => expect(screen.getAllByText("Read later")).toHaveLength(2));

    await press("z");
    await shows("Taken back.");
    expect(namesOn(0)).toEqual([]);
    await eventually(() => expect(screen.queryByText("Read later")).toBeNull());
  });

  test("T on a tag that is there takes it off, and so does Shift+T", async () => {
    await tag("Rust", 0, 1);
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("t");
    await screen.findByLabelText("on all of them");
    await choose("rust");
    await shows("Took “Rust” off");
    expect(namesOn(0)).toEqual([]);
    await press("n");
    await press("T", { shiftKey: true });
    await choose("rust");
    await eventually(() => expect(namesOn(1)).toEqual([]));
    // Nothing left to take off, and no empty box to say so.
    await eventually(() => expect(screen.queryByRole("dialog")).toBeNull());
    await press("T", { shiftKey: true });
    await shows("There is no tag to take off.");
  });

  test("with Shift several are put on, one after the other", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("t");
    await choose("one", { shiftKey: true });
    await choose("two", { shiftKey: true });
    await choose("three");
    await eventually(() => expect(namesOn(0)).toEqual(["one", "two", "three"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("X picks articles, and they are tagged together", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("x");
    await press("n");
    await press("n");
    await press("x");
    await shows("2 selected");
    await press("t");
    await shows("Tag 2 articles");
    await choose("Rust");
    await shows("Tagged 2 articles “Rust”");
    expect([0, 1, 2].map(namesOn)).toEqual([["Rust"], [], ["Rust"]]);
    // Still picked, for the next thing to do with them.
    expect([0, 1, 2].map(isPicked)).toEqual([true, false, true]);
    await press("Escape");
    await eventually(() => expect(screen.queryByText("2 selected")).toBeNull());
  });

  test("a click with Shift picks everything in between", async () => {
    visit("/ui/");
    await shows("Article 0");
    await click(screen.getByRole("checkbox", { name: "Select: Article 2" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Select: Article 5" }), {
        shiftKey: true,
      });
    });
    await shows("4 selected");
    expect([1, 2, 3, 4, 5, 6].map(isPicked)).toEqual([false, true, true, true, true, false]);
    expect(openArticle()).toBeNull();
  });

  test("a box clicked with the mouse does not keep the keys", async () => {
    visit("/ui/");
    await shows("Article 0");
    const box = screen.getByRole("checkbox", { name: "Select: Article 2" });
    box.focus();
    await act(async () => {
      fireEvent.click(box, { detail: 1 });
    });
    await shows("1 selected");
    expect(document.activeElement).not.toBe(box);
  });

  test("the whole list is tagged, also what is not loaded", async () => {
    visit("/ui/?show=all");
    await shows("Article 0");
    expect(screen.queryByText("Article 55")).toBeNull();
    await press("S", { shiftKey: true });
    await shows("60 selected");
    await press("t");
    await choose("Everything");
    await shows("Tagged 60 articles “Everything”");
    expect(daemon.changes.at(-1)?.body).toEqual({
      target: { ids: daemon.items.map((entry) => entry.id) },
      add: [{ name: "Everything" }],
    });
  });

  test("one can be left out of everything", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("S", { shiftKey: true });
    await shows("60 selected");
    await press("x");
    await shows("59 selected");
    expect([0, 1].map(isPicked)).toEqual([false, true]);
  });

  test("everything of a list by interest is what it shows", async () => {
    const { views } = await import("./data/settings.ts");
    // More than it shows, which is the best 200.
    const more = Array.from({ length: 200 }, (_, n) => ({
      ...(daemon.items[0] as ItemSummary),
      id: id(1000 + n),
    }));
    daemon.items.push(...more);
    await act(async () => views.set({ all: { sort: "score" } }));
    visit("/ui/");
    await shows("Article 1");
    await press("n");
    await press("S", { shiftKey: true });
    await shows("200 selected");
    await act(async () => views.set({}));
  });

  test("everything under one tag moves to another", async () => {
    await tag("Old", 1, 3);
    visit("/ui/tag/tag-1");
    await shows("Article 3");
    await press("S", { shiftKey: true });
    await shows("2 selected");
    await press("T", { shiftKey: true });
    await choose("old");
    await eventually(() => expect(namesOn(1)).toEqual([]));
    await press("t");
    await choose("New");
    await eventually(() => expect([1, 3].map(namesOn)).toEqual([["New"], ["New"]]));
  });

  test("part of a name means the tag there is, and not a new one", async () => {
    await tag("Golang", 5);
    await tag("Mango", 5);
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("t");
    await choose("go");
    await eventually(() => expect(namesOn(0)).toEqual(["Golang"]));
  });

  test("what a model attached becomes one's own with T", async () => {
    await tag("Rust", 0);
    Object.assign(daemon.items[0]?.tags[0] as object, { by: "model" });
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("t");
    await choose("rust");
    await shows("Tagged “Rust”");
    expect(daemon.items[0]?.tags).toEqual([{ id: "tag-1", name: "Rust", by: "person" }]);
  });

  test("the keys go on working after a box was clicked", async () => {
    visit("/ui/");
    await shows("Article 0");
    const box = screen.getByRole("checkbox", { name: "Select: Article 2" });
    box.focus();
    await click(box);
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "t", code: "KeyT", bubbles: true }));
    });
    await shows("Tag this article");
    await act(async () => {
      fireEvent.keyDown(await screen.findByRole("combobox"), { key: "Escape", code: "Escape" });
    });
    // And the focus is back where it was.
    await eventually(() => expect(document.activeElement).toBe(box));
  });

  test("Z before the daemon has answered is about what was just done", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("t");
    await choose("first");
    await shows("Tagged “first”");
    const release = daemon.holdChanges();
    await press("t");
    await choose("second");
    await press("z");
    await act(async () => release());
    await shows("Taken back.");
    expect(namesOn(0)).toEqual(["first"]);
  });

  test("a page that was on its way while tagging shows the tags all the same", async () => {
    visit("/ui/");
    await shows("Article 0");
    for (let n = 0; n < 39; n++) await press("n");
    const release = daemon.holdLists();
    await press("n");
    await press("n");
    await press("S", { shiftKey: true });
    await shows("60 selected");
    await press("t");
    await choose("late");
    await shows("Tagged 60 articles “late”");
    await act(async () => release());
    const row = (await shows("Article 55")).closest("[data-item]") as HTMLElement;
    await eventually(() => expect(within(row).getByText("late")).toBeDefined());
  });

  test("with Shift, what was refused can be tried again", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await tag("Rust", 5);
    await act(() => queryClient.invalidateQueries({ queryKey: ["tags"] }));
    await press("t");
    daemon.fail(true);
    await choose("Rust", { shiftKey: true });
    await shows("Not done: the disk is full");
    daemon.fail(false);
    await choose("Rust");
    await eventually(() => expect(namesOn(0)).toEqual(["Rust"]));
  });

  test("a tag taken back in the box can be put on again there", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("t");
    await choose("Rust", { shiftKey: true });
    await shows("Tagged “Rust”");
    await screen.findByLabelText("on all of them");
    await click(await screen.findByRole("button", { name: /^Undo/ }));
    await shows("Taken back.");
    expect(namesOn(0)).toEqual([]);
    await choose("Rust");
    await eventually(() => expect(namesOn(0)).toEqual(["Rust"]));
  });

  test("a search of too many words is not picked as a whole, and says so", async () => {
    visit(`/ui/search?q=${encodeURIComponent(Array(33).fill("a").join(" "))}`);
    daemon.items[0] = { ...(daemon.items[0] as ItemSummary), title: Array(33).fill("a").join(" ") };
    await shows(/^a a a/);
    await press("S", { shiftKey: true });
    await shows("Only a search of up to 32 words can be picked as a whole.");
  });

  test("a name of which nothing is left is neither offered nor any tag there is", async () => {
    await tag("Rust", 5);
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("t");
    await type(await screen.findByRole("combobox"), "--");
    expect(screen.queryByRole("option")).toBeNull();
  });

  test("a search of a tag goes on without it when the tag is deleted", async () => {
    await tag("Old", 5, 50);
    visit("/ui/search?q=Article%205&tag=tag-1");
    await shows("Article 50");
    await click(await screen.findByRole("button", { name: "Manage tags" }));
    await click(await screen.findByRole("button", { name: "Delete: Old" }));
    await eventually(() => expect(location.search).toBe("?q=Article+5"));
    await shows("Article 51");
  });

  test("picks of one search are not those of another", async () => {
    visit("/ui/search?q=Article%205&label=Tech");
    await shows("Article 50");
    await click(await screen.findByRole("button", { name: "Search everywhere" }));
    await shows("Article 51");
    await press("n");
    await press("x");
    await shows("1 selected");
    await back();
    await eventually(() => expect(screen.queryByText("1 selected")).toBeNull());
  });

  test("in full the articles have a box as well, and clearing leaves the open one alone", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("j");
    await shows("Body of Article 0");
    await press("x");
    expect(isPicked(0)).toBe(true);
    await click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText("1 selected")).toBeNull();
    expect(openArticle()).toBe(id(0));
  });

  test("everything a search finds is what holds the words, however many", async () => {
    visit("/ui/search?q=Article");
    await shows("Article 0");
    await press("S", { shiftKey: true });
    await shows("60 selected");
    await press("t");
    await choose("found");
    await shows("Tagged 60 articles “found”");
  });

  test("the list of a tag holds the read ones, and can be left for another", async () => {
    await tag("Rust", 1, 3);
    (daemon.items[1] as ItemSummary).readAt = "2026-12-30T00:00:00.000Z";
    visit("/ui/");
    await shows("Article 0");
    await click(await screen.findByRole("link", { name: /^Rust/ }));
    await eventually(() => expect(screen.queryByText("Article 0")).toBeNull());
    await shows("Article 1");
    await shows("Article 3");
    expect(location.pathname).toBe("/ui/tag/tag-1");
    expect(location.search).toBe("");
    await press("!", { code: "Digit1", shiftKey: true });
    await eventually(() => expect(location.search).toBe("?show=unread"));
    await eventually(() => expect(screen.queryByText("Article 1")).toBeNull());
  });

  test("what was picked does not follow into another list", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    await press("x");
    await shows("1 selected");
    await press("J", { shiftKey: true });
    await press("O", { shiftKey: true });
    await eventually(() => expect(location.pathname).toBe("/ui/label/News"));
    await shows("Article 1");
    expect(screen.queryByText("1 selected")).toBeNull();
  });

  describe("putting them in order", () => {
    const manage = async () => {
      await click(await screen.findByRole("button", { name: "Manage tags" }));
      return within(await screen.findByRole("dialog"));
    };
    beforeEach(async () => {
      await tag("Rust", 0, 1);
      await tag("rustlang", 1, 2);
    });

    test("a new name is on the articles at once", async () => {
      visit("/ui/");
      await shows("Article 0");
      const dialog = await manage();
      await click(dialog.getByRole("button", { name: "Rename: Rust" }));
      const box = dialog.getByRole("textbox");
      await act(async () => {
        fireEvent.change(box, { target: { value: "Rust!" } });
        fireEvent.submit(box);
      });
      await shows("Renamed to “Rust!”");
      expect(namesOn(0)).toEqual(["Rust!"]);
      await eventually(() => expect(screen.queryByText("Rust")).toBeNull());
    });

    test("a name that is taken offers to merge", async () => {
      visit("/ui/tag/tag-2");
      await shows("Article 2");
      const dialog = await manage();
      await click(dialog.getByRole("button", { name: "Rename: rustlang" }));
      const box = dialog.getByRole("textbox");
      await act(async () => {
        fireEvent.change(box, { target: { value: "rust" } });
        fireEvent.submit(box);
      });
      await click(await dialog.findByRole("button", { name: "Merge into “Rust”" }));
      await eventually(() =>
        expect([0, 1, 2].map(namesOn)).toEqual([["Rust"], ["Rust"], ["Rust"]]),
      );
      // The list of a tag that is gone goes on as the one it went into.
      await eventually(() => expect(location.pathname).toBe("/ui/tag/tag-1"));
    });

    test("a deleted one is off everything, and Z brings it back", async () => {
      visit("/ui/");
      await shows("Article 0");
      const dialog = await manage();
      await click(dialog.getByRole("button", { name: "Delete: Rust" }));
      await shows("Deleted “Rust”, which was on 2 articles");
      expect(namesOn(0)).toEqual([]);
      // There too, because nothing asked first.
      await press("z");
      await eventually(() => expect(namesOn(0)).toEqual(["Rust"]));
    });
  });

  test("what the daemon refuses is said, and nothing changes", async () => {
    visit("/ui/");
    await shows("Article 0");
    await press("n");
    daemon.fail(true);
    await press("t");
    await choose("Rust");
    await shows("Not done: the disk is full");
    expect(screen.queryByText("Rust")).toBeNull();
  });
});

describe("a wall of pictures", () => {
  let screen: ReturnType<typeof installPictures>;
  /** Shapes are kept for as long as the page lives, so each test has its own pictures. */
  let round = 0;
  const address = (n: number) => `https://pictures.example/${round}/${n}.jpg`;

  beforeEach(async () => {
    round++;
    screen = installPictures();
    daemon.items.splice(6);
    for (const [n, entry] of daemon.items.entries()) {
      // The last one has only words.
      Object.assign(entry, { id: id(round * 1000 + n), imageUrl: n === 5 ? null : address(n) });
    }
    const { views } = await import("./data/settings.ts");
    views.set({ all: { mode: "pictures" } });
  });
  afterEach(async () => {
    testing.cleanup();
    screen.uninstall();
    const { views } = await import("./data/settings.ts");
    views.set({});
  });

  const tile = (n: number) =>
    document.querySelector<HTMLElement>(`li[data-item="${id(round * 1000 + n)}"]`);
  const image = (n: number) => tile(n)?.querySelector("img") as HTMLImageElement;
  const isUnread = (n: number) => tile(n)?.textContent?.includes("Unread");
  const arriveAll = async () => {
    await eventually(() => expect(screen.pictures.size).toBe(5));
    for (const picture of screen.pictures.values()) picture.arrive();
    await eventually(() => expect(Boolean(tile(5))).toBe(true));
  };
  const load = (n: number) => testing.act(async () => void testing.fireEvent.load(image(n)));
  const see = (n: number, ratio = 1) => testing.act(async () => screen.see(image(n), ratio));
  const sent = () =>
    testing.act(async () => void (await (await import("./data/sending.ts")).gatheredSent()));
  const readOnes = () => daemon.items.flatMap((entry, n) => (entry.readAt ? [n] : []));

  test("pictures get their places in the order of the list, whichever arrives first", async () => {
    visit("/ui/");
    await eventually(() => expect(screen.pictures.size).toBe(5));
    screen.pictures.get(address(0))?.arrive();
    screen.pictures.get(address(2))?.arrive();
    await eventually(() => expect(Boolean(tile(0))).toBe(true));
    expect(Boolean(tile(1))).toBe(false);
    expect(Boolean(tile(2))).toBe(false);
    // One that fails is shown by its words, and holds nobody up.
    screen.pictures.get(address(1))?.fail();
    await eventually(() => expect(Boolean(tile(2))).toBe(true));
    expect(Boolean(image(1))).toBe(false);
    expect(tile(1)?.textContent).toContain("Article 1");
  });

  test("what was seen is read, together and as a glance", async () => {
    visit("/ui/");
    await arriveAll();
    for (const n of [0, 1, 2]) await load(n);
    await see(0);
    await see(1, 0.4);
    await see(2, 0.5);
    // Shown at once, and sent with the rest.
    expect([0, 1, 2, 3, 5].map(isUnread)).toEqual([false, true, false, true, true]);
    expect(daemon.changes).toEqual([]);
    await sent();
    expect(daemon.changes).toEqual([
      {
        path: "/items/state",
        body: { read: true, glanced: true, ids: [0, 2].map((n) => daemon.items[n]?.id as string) },
      },
    ]);
    // Nothing it was told about twice is sent twice.
    await see(0);
    await sent();
    expect(daemon.changes).toHaveLength(1);
  });

  test("one that had not loaded was not seen", async () => {
    visit("/ui/");
    await arriveAll();
    await see(0);
    expect(isUnread(0)).toBe(true);
  });

  test("Z makes them unread again, without what was opened, and they stay so", async () => {
    visit("/ui/");
    await arriveAll();
    for (const n of [0, 1, 2]) await load(n);
    for (const n of [0, 1]) await see(n);
    await testing.screen.findByRole("button", { name: "Make 2 unread again" });

    // Opened, it is read like any other: the daemon is told so although it was read.
    await press("j");
    await shows("Body of Article 0");
    expect(daemon.changes.at(-1)).toEqual({
      path: `/items/${daemon.items[0]?.id}/state`,
      body: { read: true },
    });
    // What lies under an open article is not being looked at.
    await see(2);
    expect(isUnread(2)).toBe(true);
    await press("Escape");
    await eventually(() => expect(Boolean(document.querySelector("[data-over]"))).toBe(false));

    await press("z");
    await shows("Unread again.");
    expect(readOnes()).toEqual([0]);
    expect(daemon.items[0]?.glanced).toBe(false);
    expect(Boolean(testing.screen.queryByRole("button", { name: /unread again/ }))).toBe(false);
    await see(1);
    expect(isUnread(1)).toBe(true);
    await see(2);
    expect(isUnread(2)).toBe(false);
  });

  test("one that loads under an open article was not seen, and is once that is closed", async () => {
    visit("/ui/");
    await arriveAll();
    await press("j");
    await shows("Body of Article 0");
    await load(2);
    await see(2);
    expect(isUnread(2)).toBe(true);
    await press("Escape");
    await eventually(() => expect(Boolean(document.querySelector("[data-over]"))).toBe(false));
    await see(2);
    expect(isUnread(2)).toBe(false);
  });

  test("an open article has the focus, and what is under it cannot get it", async () => {
    visit("/ui/");
    await arriveAll();
    await press("j");
    await shows("Body of Article 0");
    expect(document.activeElement?.hasAttribute("data-article")).toBe(true);
    expect(Boolean(tile(1)?.closest("[inert]"))).toBe(true);
    await press("Escape");
    await eventually(() => expect(Boolean(tile(1)?.closest("[inert]"))).toBe(false));
    expect(document.activeElement?.closest("li")?.dataset.item).toBe(daemon.items[0]?.id);
  });

  test("what can be taken back is what passed by since the wall was opened", async () => {
    visit("/ui/");
    await arriveAll();
    for (const n of [0, 1]) await load(n);
    await see(0);
    await testing.screen.findByRole("button", { name: "Make 1 unread again" });
    await press("1");
    await press("6");
    await eventually(() => expect(Boolean(tile(1))).toBe(true));
    for (const n of [0, 1]) await load(n);
    await see(0);
    expect(Boolean(testing.screen.queryByRole("button", { name: /unread again/ }))).toBe(false);
    await see(1);
    const button = await testing.screen.findByRole("button", { name: "Make 1 unread again" });
    await testing.act(async () => button.click());
    await shows("Unread again.");
    expect(readOnes()).toEqual([0]);
  });

  test("the other reports of a story are read and taken back along with the one seen", async () => {
    (daemon.items[3] as ItemSummary).title = "Article 1";
    visit("/ui/");
    await arriveAll();
    await load(1);
    await see(1);
    await sent();
    expect(readOnes()).toEqual([1, 3]);
    await eventually(() => expect(isUnread(3)).toBe(false));
    // It counts what passed by, and not what went along with it.
    await testing.screen.findByRole("button", { name: "Make 1 unread again" });
    await press("z");
    await shows("Unread again.");
    expect(readOnes()).toEqual([]);
    expect([1, 3].map(isUnread)).toEqual([true, true]);
  });

  test("pictures that never come are given up together", async () => {
    visit("/ui/");
    await eventually(() => expect(screen.pictures.size).toBe(5));
    screen.pictures.get(address(0))?.arrive();
    await eventually(() => expect(Boolean(tile(0))).toBe(true));
    expect(Boolean(tile(1))).toBe(false);
    // The first after three seconds, and those behind it have had theirs by then.
    await testing.act(() => Bun.sleep(3_200));
    expect([1, 2, 3, 4, 5].map((n) => Boolean(tile(n)))).toEqual([true, true, true, true, true]);
  });

  test("a refresh has only what was not seen", async () => {
    visit("/ui/");
    await arriveAll();
    await load(0);
    await see(0);
    await press("r");
    await eventually(() => expect(Boolean(tile(1))).toBe(true));
    expect(Boolean(tile(0))).toBe(false);
    expect(readOnes()).toEqual([0]);
  });

  test("one made unread by hand right after it was seen is unread", async () => {
    visit("/ui/");
    await arriveAll();
    await load(0);
    await see(0);
    await press("n");
    await press("m");
    await sent();
    expect(daemon.changes.map(({ body }) => (body as { read: boolean }).read)).toEqual([
      true,
      false,
    ]);
    expect(isUnread(0)).toBe(true);
    expect(readOnes()).toEqual([]);
  });

  test("glances that cannot be saved are unread again", async () => {
    visit("/ui/");
    await arriveAll();
    await load(0);
    await see(0);
    daemon.fail(true);
    await sent();
    await shows(/Not saved/);
    expect(isUnread(0)).toBe(true);
  });

  test("an article opens with its picture, which its body does not repeat", async () => {
    visit("/ui/");
    await arriveAll();
    await press("j");
    await shows("Body of Article 0");
    const over = document.querySelector("[data-over]");
    expect([...(over?.querySelectorAll("img") ?? [])].map((one) => one.src)).toEqual([address(0)]);
    // The wall is still there.
    expect(Boolean(tile(3))).toBe(true);
  });
});
