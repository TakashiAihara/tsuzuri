import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";

import { BlockedTargetError, createFetcher, RobotsDisallowedError } from "./fetcher.ts";
import { ROBOTS_MAX_BYTES } from "./robots.ts";

/**
 * The fetcher, against a real server.
 *
 * The target check is injected rather than real, because the stub necessarily
 * lives on loopback and the real check exists to refuse loopback. What is real
 * here is the redirect handling: that every hop is offered to the check, and
 * that a chain terminates.
 */

type Route = (request: Request) => Response | Promise<Response>;
const routes: Record<string, Route> = {};

const server = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    const route = routes[pathname];
    return route ? route(request) : new Response("not found", { status: 404 });
  },
});

const base = `http://127.0.0.1:${server.port}`;

afterAll(() => {
  server.stop(true);
});

routes["/feed"] = () => new Response("<rss/>", { headers: { "content-type": "application/xml" } });
routes["/once"] = () => Response.redirect(`${base}/feed`, 302);
routes["/private"] = () => Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
routes["/loop"] = () => Response.redirect(`${base}/loop`, 302);
routes["/agent"] = (request) => new Response(request.headers.get("user-agent") ?? "");

/** Accepts everything, so loopback works; used where the check is not the subject. */
const allowAll = async () => ({ ok: true as const });

function fetcher(overrides: Partial<Parameters<typeof createFetcher>[0]> = {}) {
  return createFetcher({
    userAgent: "tsuzuri-test/0",
    timeoutMs: 5_000,
    hostMinIntervalMs: 0,
    checkTarget: allowAll,
    ...overrides,
  });
}

describe("createFetcher", () => {
  test("fetches a permitted URL", async () => {
    const response = await fetcher()(`${base}/feed`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<rss/>");
  });

  test("identifies itself", async () => {
    const response = await fetcher()(`${base}/agent`);
    expect(await response.text()).toBe("tsuzuri-test/0");
  });

  test("keeps the distance between requests to one host, and only that one", async () => {
    const at: number[] = [];
    routes["/spaced"] = () => {
      at.push(performance.now());
      return new Response("ok");
    };
    const spaced = fetcher({ hostMinIntervalMs: 100 });
    const startedAt = performance.now();
    await Promise.all([
      ...Array.from({ length: 4 }, () => spaced(`${base}/spaced`)),
      spaced(`${base.replace("127.0.0.1", "localhost")}/feed`).then(() => {
        expect(performance.now() - startedAt).toBeLessThan(250);
      }),
    ]);
    expect(at).toHaveLength(4);
    // The server sees them a little closer or further apart than they left.
    expect((at[3] as number) - (at[0] as number)).toBeGreaterThanOrEqual(280);
  });

  test("requests given up on while they wait for their turn do not hold up the next", async () => {
    const spaced = fetcher({ hostMinIntervalMs: 300 });
    const stop = new AbortController();
    const startedAt = Date.now();
    await spaced(`${base}/feed`);
    const abandoned = Array.from({ length: 10 }, () =>
      spaced(`${base}/feed`, { signal: stop.signal }).catch(() => "given up"),
    );
    stop.abort();

    expect((await spaced(`${base}/feed`)).status).toBe(200);

    expect(await Promise.all(abandoned)).toEqual(Array(10).fill("given up"));
    // The distance to the first request, and not to ten that were never made.
    const took = Date.now() - startedAt;
    expect(took).toBeGreaterThanOrEqual(290);
    expect(took).toBeLessThan(1500);
  });

  test("the wait for a turn does not count against the timeout", async () => {
    const spaced = fetcher({ hostMinIntervalMs: 60, timeoutMs: 100 });
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => spaced(`${base}/feed`).then((response) => response.status)),
    );
    expect(responses).toEqual(Array(5).fill(200));

    routes["/hang"] = () => sleep(1_000).then(() => new Response("late"));
    await expect(spaced(`${base}/hang`)).rejects.toThrow("timed out");
  });

  test("refuses a target the check rejects, before making the request", async () => {
    let requested = false;
    routes["/never"] = () => {
      requested = true;
      return new Response("should not happen");
    };
    const blocked = fetcher({
      checkTarget: async () => ({ ok: false, reason: "not a public address" }),
    });
    await expect(blocked(`${base}/never`)).rejects.toThrow(BlockedTargetError);
    expect(requested).toBe(false);
  });

  test("follows a redirect and returns the destination", async () => {
    const response = await fetcher()(`${base}/once`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<rss/>");
  });

  test("offers every hop to the check, not only the first", async () => {
    // The reason redirects are followed by hand. With redirect: "follow" the
    // destination was never examined, which made the subscribe-time check
    // decorative: a public URL could land anywhere.
    const seen: string[] = [];
    const recording = fetcher({
      checkTarget: async (url) => {
        seen.push(url);
        return { ok: true };
      },
    });
    await recording(`${base}/once`);
    expect(seen).toEqual([`${base}/once`, `${base}/feed`]);
  });

  test("refuses a redirect into a private address", async () => {
    // The attack the whole change exists for: a public feed URL that redirects
    // to cloud metadata.
    const guarded = fetcher({
      checkTarget: async (url) =>
        url.includes("169.254.169.254")
          ? { ok: false, reason: "not a public address" }
          : { ok: true },
    });
    await expect(guarded(`${base}/private`)).rejects.toThrow(/169\.254\.169\.254/);
  });

  test("gives up on a redirect loop rather than following it forever", async () => {
    await expect(fetcher({ maxRedirects: 3 })(`${base}/loop`)).rejects.toThrow(
      /too many redirects/,
    );
  });

  test("names the original URL and where it stopped", async () => {
    const failed = fetcher({ maxRedirects: 1 })(`${base}/loop`);
    await expect(failed).rejects.toThrow(new RegExp(`${server.port}/loop`));
  });

  test("a caller's abort signal still cancels", async () => {
    routes["/slow"] = async () => {
      await Bun.sleep(3000);
      return new Response("late");
    };
    const controller = new AbortController();
    const pending = fetcher()(`${base}/slow`, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });
});

test("what signs a request stays behind where a redirect leads to another site", async () => {
  const other = Bun.serve({
    port: 0,
    fetch: (request) => new Response(request.headers.get("authorization") ?? "unsigned"),
  });
  try {
    routes["/signed"] = (request) => new Response(request.headers.get("authorization"));
    routes["/away"] = () => Response.redirect(`http://127.0.0.1:${other.port}/`, 302);
    const additions = {
      signature: { accessKeyId: "id", secretAccessKey: ["$", "{K}"].join(""), region: "auto" },
    };
    const fetch = fetcher({ secrets: new Map([["K", { value: "opensesame", origin: base }]]) });
    const signed = await (await fetch(`${base}/signed`, { additions })).text();
    expect(signed).toStartWith("AWS4-HMAC-SHA256 Credential=id/");
    expect(signed).not.toContain("opensesame");
    expect(await (await fetch(`${base}/away`, { additions })).text()).toBe("unsigned");
  } finally {
    other.stop(true);
  }
});

describe("robots.txt", () => {
  /** A site of its own, so that what is remembered of one test is not of the next. */
  function site(robots: () => Response | Promise<Response>) {
    const seen: string[] = [];
    const at: number[] = [];
    const own = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname, search } = new URL(request.url);
        seen.push(pathname + search);
        at.push(performance.now());
        return pathname === "/robots.txt" ? robots() : new Response(`page ${pathname}`);
      },
    });
    sites.push(own);
    return { url: `http://127.0.0.1:${own.port}`, seen, at };
  }
  const sites: { stop: (force: boolean) => unknown }[] = [];
  afterAll(() => {
    for (const each of sites) each.stop(true);
  });
  const saying = (text: string) => () => new Response(text);
  const init = { robots: true };

  test("is asked once per site, and only when the caller wants it to be", async () => {
    const { url, seen } = site(saying("User-agent: *\nDisallow: /private"));
    const get = fetcher();
    await get(`${url}/private`);
    expect(seen).toEqual(["/private"]);
    await Promise.all([get(`${url}/a`, init), get(`${url}/b`, init), get(`${url}/c`, init)]);
    expect(seen.filter((path) => path === "/robots.txt")).toHaveLength(1);
    expect(seen.slice(1).sort()).toEqual(["/a", "/b", "/c", "/robots.txt"]);
  });

  test("keeps a page it disallows from being requested, going by path and query", async () => {
    const { url, seen } = site(saying("User-agent: tsuzuri-test\nDisallow: /*?page="));
    const get = fetcher();
    expect(await (await get(`${url}/list`, init)).text()).toBe("page /list");
    await expect(get(`${url}/list?page=2`, init)).rejects.toThrow(RobotsDisallowedError);
    expect(seen).toEqual(["/robots.txt", "/list"]);
  });

  test("is asked of where a redirect leads as well", async () => {
    const closed = site(saying("User-agent: *\nDisallow: /"));
    routes["/away"] = () => Response.redirect(`${closed.url}/page`, 302);
    await expect(fetcher()(`${base}/away`, init)).rejects.toThrow(
      `${closed.url}/robots.txt does not allow tsuzuri-test to fetch /page`,
    );
    expect(closed.seen).toEqual(["/robots.txt"]);
  });

  test("not being there is permission, not answering is not", async () => {
    const none = site(() => new Response("", { status: 404 }));
    expect((await fetcher()(`${none.url}/a`, init)).status).toBe(200);

    const down = site(() => new Response("", { status: 503 }));
    const get = fetcher();
    await expect(get(`${down.url}/a`, init)).rejects.toThrow(/could not be read: HTTP 503/);
    // Not asked again right away for the next page of the same site.
    await expect(get(`${down.url}/b`, init)).rejects.toThrow(/HTTP 503/);
    expect(down.seen).toEqual(["/robots.txt"]);
  });

  test("a caller that gives up while asking takes nobody with it", async () => {
    let answer = () => {};
    const { url, seen } = site(
      () =>
        new Promise<Response>((resolve) => {
          if (seen.length > 1) resolve(new Response(""));
          else answer = () => resolve(new Response(""));
        }),
    );
    const get = fetcher();
    const leaving = new AbortController();
    const left = get(`${url}/a`, { ...init, signal: leaving.signal });
    await sleep(30);
    const waiting = get(`${url}/b`, init);
    leaving.abort(new Error("gone"));
    await expect(left).rejects.toThrow();
    expect(await (await waiting).text()).toBe("page /b");
    answer();
  });

  test("one that does not answer in time is not waited for again by each in line", async () => {
    const { url, seen } = site(() => new Promise<Response>(() => {}));
    const get = fetcher({ timeoutMs: 200 });
    const startedAt = performance.now();
    const pages = ["/a", "/b", "/c", "/d", "/e"];
    for (const result of await Promise.allSettled(pages.map((page) => get(url + page, init)))) {
      expect(result).toMatchObject({
        status: "rejected",
        reason: { message: `${url}/robots.txt could not be read: timed out after 200 ms` },
      });
    }
    expect(performance.now() - startedAt).toBeLessThan(600);
    expect(seen).toEqual(["/robots.txt"]);
  });

  test("the slower of a host's two sites sets its distance, whichever was read last", async () => {
    const at: number[] = [];
    const answers = spyOn(globalThis, "fetch").mockImplementation((async (input: string) => {
      at.push(performance.now());
      const delay = input.startsWith("https:") ? 0.2 : 0;
      return new Response(`User-agent: *\nCrawl-delay: ${delay}`);
    }) as unknown as typeof fetch);
    try {
      const get = fetcher();
      await get("https://two.example/a", init);
      await get("http://two.example/a", init);
      await get("http://two.example/b", init);
    } finally {
      answers.mockRestore();
    }
    expect(at).toHaveLength(5);
    expect((at[4] as number) - (at[3] as number)).toBeGreaterThanOrEqual(190);
  });

  test("is read as far as a robots.txt has to be, however long it goes on", async () => {
    let sent = 0;
    const endless = site(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              const rules = sent === 0 ? "User-agent: *\nDisallow: /private\n" : "";
              controller.enqueue(new TextEncoder().encode(rules + "#\n".repeat(50_000)));
              sent += 1;
            },
          }),
        ),
    );
    const own = fetcher();
    expect(await (await own(`${endless.url}/a`, init)).text()).toBe("page /a");
    await expect(own(`${endless.url}/private`, init)).rejects.toThrow(RobotsDisallowedError);
  });

  test("a line that is cut where the reading ends is no rule", async () => {
    const start = "User-agent: *\nDisallow: /private\n";
    const rule = "Disallow: /";
    // What is read is the rule and nothing of the path after it.
    const filler = `${"#".repeat(ROBOTS_MAX_BYTES - start.length - rule.length - 1)}\n`;
    const { url } = site(saying(`${start}${filler}${rule}elsewhere\n`));
    const get = fetcher();
    expect(await (await get(`${url}/a`, init)).text()).toBe("page /a");
    await expect(get(`${url}/private`, init)).rejects.toThrow(RobotsDisallowedError);
  });

  test("its crawl-delay sets the distance between requests", async () => {
    const { url, at } = site(saying("User-agent: *\nCrawl-delay: 0.15"));
    const get = fetcher();
    await Promise.all([get(`${url}/a`, init), get(`${url}/b`, init)]);
    expect(at).toHaveLength(3);
    expect((at[2] as number) - (at[0] as number)).toBeGreaterThanOrEqual(280);
  });

  test("is held to the same rules about where requests may go", async () => {
    const { url, seen } = site(() => Response.redirect("http://169.254.169.254/robots.txt", 302));
    const checked: string[] = [];
    const get = fetcher({
      checkTarget: async (target) => {
        checked.push(target);
        return target.includes("169.254") ? { ok: false, reason: "link-local" } : { ok: true };
      },
    });
    await expect(get(`${url}/a`, init)).rejects.toThrow(/could not be read.*link-local/);
    expect(checked).toEqual([`${url}/a`, `${url}/robots.txt`, "http://169.254.169.254/robots.txt"]);
    expect(seen).toEqual(["/robots.txt"]);
  });
});
