import { afterAll, describe, expect, test } from "bun:test";

import { createFetcher } from "./fetcher.ts";
import { createRedactor, type FetchSecrets, fetchSecretsFromEnv } from "./secrets.ts";

/** Written this way so that no template string is meant. */
const ref = (name: string) => `$\{${name}}`;

describe("fetchSecretsFromEnv", () => {
  test("a secret is a value and the site it is for", () => {
    const secrets = fetchSecretsFromEnv({
      FETCH_SECRET_NEWS_API: "abc123",
      FETCH_SECRET_NEWS_API_ORIGIN: "https://api.example.com/v2/",
      FETCH_SECRET_UNUSED: "",
      FETCH_TIMEOUT_MS: "5",
    });
    expect([...secrets]).toEqual([
      ["NEWS_API", { value: "abc123", origin: "https://api.example.com" }],
    ]);
  });

  test.each([
    [{ FETCH_SECRET_A: "sesame1" }, "FETCH_SECRET_A needs FETCH_SECRET_A_ORIGIN"],
    [{ FETCH_SECRET_A: "sesame1", FETCH_SECRET_A_ORIGIN: "example.com" }, "needs"],
    [{ FETCH_SECRET_A: "sesame1", FETCH_SECRET_A_ORIGIN: "file:///etc" }, "needs"],
    [{ FETCH_SECRET_A_ORIGIN: "https://example.com" }, "is for no secret"],
    [{ FETCH_SECRET_a: "sesame1", FETCH_SECRET_a_ORIGIN: "https://example.com" }, "capitals"],
    [
      { FETCH_SECRET_A: "sesame\n1", FETCH_SECRET_A_ORIGIN: "https://example.com" },
      "cannot be sent",
    ],
    [{ FETCH_SECRET_A: "sesam", FETCH_SECRET_A_ORIGIN: "https://example.com" }, "too short"],
  ])("%o is refused, without saying the value", (env, message) => {
    let said = "";
    try {
      fetchSecretsFromEnv(env);
    } catch (error) {
      said = (error as Error).message;
    }
    expect(said).toContain(message);
    expect(said).not.toContain("sesam");
  });
});

describe("a request with secrets", () => {
  const VALUE = "s3cr3t/with+signs";
  type Seen = { path: string; query: string; headers: Headers };
  const seen: Seen[] = [];
  let answer: (request: Request) => Response | Promise<Response> = () => new Response("ok");
  const record = (request: Request) => {
    const { pathname, search } = new URL(request.url);
    seen.push({ path: pathname, query: search, headers: request.headers });
    return answer(request);
  };
  const site = Bun.serve({ port: 0, fetch: record });
  const other = Bun.serve({ port: 0, fetch: record });
  const base = `http://127.0.0.1:${site.port}`;
  const elsewhere = `http://127.0.0.1:${other.port}`;
  afterAll(() => {
    site.stop(true);
    other.stop(true);
  });

  const secrets: FetchSecrets = new Map([["KEY", { value: VALUE, origin: base }]]);
  const fetcher = createFetcher({
    userAgent: "tsuzuri-test/0",
    timeoutMs: 5_000,
    hostMinIntervalMs: 0,
    checkTarget: async () => ({ ok: true }),
    secrets,
  });
  const inHeader = { headers: { authorization: `Bearer ${ref("KEY")}`, "x-plain": "1" } };
  const inQuery = { query: { key: ref("KEY"), page: "1" } };

  test("the site gets the values, the rest of the program does not", async () => {
    seen.length = 0;
    answer = (request) =>
      new Response(JSON.stringify({ next: request.url, sent: request.headers.get("x-key") }), {
        headers: { "x-echo": VALUE, etag: '"1"' },
      });
    const response = await fetcher(`${base}/list?a=b`, {
      additions: { ...inQuery, headers: { "x-key": ref("KEY") } },
    });
    expect(new URLSearchParams(seen[0]?.query).get("key")).toBe(VALUE);
    expect(seen[0]?.headers.get("x-key")).toBe(VALUE);
    expect(response.url).toBe(`${base}/list?a=b&key=***&page=1`);
    expect(response.headers.get("x-echo")).toBe("***");
    expect(response.headers.get("etag")).toBe('"1"');
    expect(await response.json()).toEqual({
      next: `${base}/list?a=b&key=***&page=1`,
      sent: "***",
    });
  });

  test("what the address says already is sent as it is written", async () => {
    seen.length = 0;
    answer = () => new Response("");
    const response = await fetcher(`${base}/list?q=a%20b&flag&page=9&sig=x%2Fy+z&`, {
      additions: inQuery,
    });
    expect(seen[0]?.query).toBe(
      `?q=a%20b&flag&sig=x%2Fy+z&key=${encodeURIComponent(VALUE)}&page=1`,
    );
    expect(response.url).toBe(`${base}/list?q=a%20b&flag&sig=x%2Fy+z&key=***&page=1`);
  });

  test("one that comes in two pieces is found, and what is around it stays whole", async () => {
    const pieces = [`é ${VALUE.slice(0, 5)}`, VALUE.slice(5), " 日本", "語"];
    answer = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (const piece of pieces) {
              controller.enqueue(new TextEncoder().encode(piece));
              await Bun.sleep(5);
            }
            controller.close();
          },
        }),
      );
    const response = await fetcher(base, { additions: inHeader });
    expect(await response.text()).toBe("é *** 日本語");
  });

  test.each([
    ["JSON with letters escaped", "s3cr3t\\/with\\u002Bsigns"],
    ["JSON with small ones", "s3cr3t\\u002fwith\\u002bsigns"],
    ["HTML", "s3cr3t&#x2F;with&#43;signs"],
    ["HTML with names", "s3cr3t&sol;with&plus;signs"],
    ["HTML without the semicolon", "s3cr3t&#x2fwith&#43signs"],
    ["HTML with zeros", "s3cr3t&#000047;with&#x00002B;signs"],
    [
      "HTML with very many zeros",
      `s3cr3t&#${"0".repeat(5000)}47;with&#x${"0".repeat(5000)}2B;signs`,
    ],
    ["JSON in JSON", "s3cr3t\\\\\\/with\\\\u002bsigns"],
    ["HTML in JSON", "s3cr3t\\u0026#47;with\\u0026plus;signs"],
    ["HTML in HTML", "s3cr3t&amp;#47;with&amp;amp;plus;signs"],
    ["a URL", "s3cr3t%2fwith%2bsigns"],
    ["a URL in a URL", "s3cr3t%252Fwith%252Bsigns"],
    ["a URL in very many", `s3cr3t%${"25".repeat(5000)}2Fwith%${"25".repeat(12)}2Bsigns`],
    [
      "HTML in very much HTML",
      `s3cr3t&${"amp;".repeat(5000)}#47;with&${"amp;".repeat(12)}plus;signs`,
    ],
  ])("one written as %s is found", async (_name, written) => {
    answer = () => new Response(`<${written}>`);
    expect(await (await fetcher(base, { additions: inHeader })).text()).toBe("<***>");
  });

  test("one is found however many pieces its zeros come in", async () => {
    const zeros = Array.from({ length: 40 }, () => "0".repeat(50));
    answer = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (const piece of [
              "-".repeat(900),
              "#0000000000|",
              "s3cr3t&#",
              ...zeros,
              "47;with+signs|",
              "x",
            ]) {
              controller.enqueue(new TextEncoder().encode(piece));
              await Bun.sleep(1);
            }
            controller.close();
          },
        }),
      );
    const response = await fetcher(base, { additions: inHeader });
    expect(await response.text()).toBe(`${"-".repeat(900)}#0000000000|***|x`);
  });

  test("of two secrets where one begins like the other, nothing is left", async () => {
    const both = createFetcher({
      userAgent: "tsuzuri-test/0",
      timeoutMs: 5_000,
      hostMinIntervalMs: 0,
      checkTarget: async () => ({ ok: true }),
      secrets: new Map([
        ["A", { value: "abcdef", origin: base }],
        ["B", { value: "abcdefTAIL", origin: base }],
      ]),
    });
    answer = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (const piece of [`${"-".repeat(300)}abcdef`, "TAIL|abcdef|", "x"]) {
              controller.enqueue(new TextEncoder().encode(piece));
              await Bun.sleep(5);
            }
            controller.close();
          },
        }),
      );
    const additions = { headers: { "x-a": ref("A"), "x-b": ref("B") } };
    const response = await both(base, { additions });
    expect(await response.text()).toBe(`${"-".repeat(300)}***|***|x`);
  });

  test("an answer that breaks off does not say one", async () => {
    // Bun names the URL in what it says about it.
    answer = () => new Response("not gzip", { headers: { "content-encoding": "gzip" } });
    const failed = await fetcher(base, { additions: inQuery })
      .then((response) => response.text())
      .catch((error: Error) => error);
    expect(failed).toBeInstanceOf(Error);
    expect(Bun.inspect(failed)).toContain("ZlibError");
    expect(Bun.inspect(failed)).not.toContain("s3cr3t");
  });

  test("one in UTF-16 is not let through", async () => {
    answer = () =>
      new Response(Buffer.from(`{"a": "${VALUE}"}`, "utf16le"), {
        headers: { "content-type": "application/json; charset=utf-16le" },
      });
    const response = await fetcher(base, { additions: inHeader });
    await expect(response.text()).rejects.toThrow("UTF-16");
    // Without a secret there is nothing to hide.
    expect((await (await fetcher(base)).arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  test("a large answer takes no time to look through", async () => {
    answer = () => new Response(`${"s3cr3t/with ".repeat(800_000)}${VALUE}`);
    const startedAt = performance.now();
    const text = await (await fetcher(base, { additions: inHeader })).text();
    expect(text).toEndWith("s3cr3t/with ***");
    expect(performance.now() - startedAt).toBeLessThan(3000);
  });

  test("an answer without a body is passed on", async () => {
    answer = () => new Response(null, { status: 304 });
    expect((await fetcher(base, { additions: inHeader })).status).toBe(304);
  });

  test("a compressed answer is readable", async () => {
    answer = () =>
      new Response(Bun.gzipSync(Buffer.from("plain")), { headers: { "content-encoding": "gzip" } });
    const response = await fetcher(base, { additions: inHeader });
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.text()).toBe("plain");
  });

  test("a redirect within the site keeps them, one to another site leaves them behind", async () => {
    seen.length = 0;
    answer = (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/a") return Response.redirect(`${base}/b`);
      if (pathname === "/b") return Response.redirect(`${elsewhere}/c`);
      return new Response("there");
    };
    await fetcher(`${base}/a`, { additions: inHeader });
    expect(seen.map(({ path, headers }) => [path, headers.get("authorization")])).toEqual([
      ["/a", `Bearer ${VALUE}`],
      ["/b", `Bearer ${VALUE}`],
      ["/c", null],
    ]);
    expect(seen[2]?.headers.get("x-plain")).toBe("1");
  });

  test("one in the address is not taken to another site", async () => {
    seen.length = 0;
    answer = (request) => Response.redirect(`${elsewhere}/new${new URL(request.url).search}`);
    await expect(fetcher(`${base}/old`, { additions: inQuery })).rejects.toThrow(
      `${base}/old?key=***&page=1 leads to ${elsewhere} with a secret in the address`,
    );
    expect(seen.map(({ path }) => path)).toEqual(["/old"]);
  });

  test("where a redirect repeats one, nothing says so", async () => {
    answer = (request) => {
      const { pathname, search } = new URL(request.url);
      return pathname === "/end" ? new Response("x") : Response.redirect(`${base}/end${search}`);
    };
    const response = await fetcher(`${base}/start`, { additions: inQuery });
    expect(response.url).toBe(`${base}/end?key=***&page=1`);

    answer = (request) => Response.redirect(request.url);
    const failed = await fetcher(`${base}/loop`, { additions: inQuery }).catch((e: Error) => e);
    expect((failed as Error).message).toContain("too many redirects");
    expect(Bun.inspect(failed)).not.toContain("s3cr3t");
  });

  test("an error of the network does not say one either", async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response() });
    const url = `http://127.0.0.1:${closed.port}`;
    await closed.stop(true);
    const failing = createFetcher({
      userAgent: "tsuzuri-test/0",
      timeoutMs: 5_000,
      hostMinIntervalMs: 0,
      checkTarget: async () => ({ ok: true }),
      secrets: new Map([["KEY", { value: VALUE, origin: url }]]),
    });
    const error = await failing(url, { additions: inQuery }).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/connect/i);
    expect(Bun.inspect(error)).not.toContain("s3cr3t");
    expect(Bun.inspect(error)).not.toContain(encodeURIComponent(VALUE));
  });

  test.each([
    ["several errors in one", new AggregateError([new Error(`no ${VALUE}`)], "all failed")],
    ["a cause that is no error", new Error("failed", { cause: { tried: [VALUE] } })],
    ["an error that ran out of time", new Error("a", { cause: new DOMException(VALUE, "Abort") })],
    ["a cause that is a map", new Error("a", { cause: new Map([["sent", VALUE]]) })],
    ["a cause that is an address", new Error("a", { cause: new URL(`https://e.com/${VALUE}`) })],
    ["a cause of the cause", new Error("a", { cause: new Error("b", { cause: VALUE }) })],
  ])("%s does not say one", (_what, error) => {
    const shown = createRedactor([VALUE]).error(error) as Error;
    expect(shown.message).toBe(error.message);
    expect(shown.cause).toBeUndefined();
    expect(shown).not.toHaveProperty("errors");
  });

  test("what is thrown and no error does not say one, nor does an error's name", () => {
    const { error } = createRedactor([VALUE]);
    expect((error(`no ${VALUE}`) as Error).message).toBe("no ***");
    expect(Bun.inspect(error({ key: VALUE }))).not.toContain(VALUE);
    expect(error("nothing")).toBe("nothing");
    const named = new Error("failed");
    named.name = VALUE;
    expect((error(named) as Error).name).toBe("***");
  });

  test("what only looks like the start of one comes back as it was", async () => {
    const odd = `%${"25".repeat(40)} &${"amp;".repeat(40)} &#${"0".repeat(40)}65; `;
    answer = () => new Response(odd.repeat(2000) + VALUE);
    const response = await fetcher(base, { additions: inHeader });
    expect(await response.text()).toBe(`${odd.repeat(2000)}***`);
  });

  test("a long one, such as a token, is no reason not to read a large answer", async () => {
    const long = "eyJ0b2tlbiI6".repeat(400);
    const page = `${JSON.stringify({ text: "plain ".repeat(20) })}\n`.repeat(6000);
    answer = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            const bytes = new TextEncoder().encode(page + long + page);
            for (let at = 0; at < bytes.length; at += 16_384) {
              controller.enqueue(bytes.slice(at, at + 16_384));
            }
            controller.close();
          },
        }),
      );
    const get = createFetcher({
      userAgent: "tsuzuri-test/0",
      timeoutMs: 5_000,
      hostMinIntervalMs: 0,
      checkTarget: async () => ({ ok: true }),
      secrets: new Map([["KEY", { value: long, origin: base }]]),
    });
    expect(await (await get(base, { additions: inHeader })).text()).toBe(`${page}***${page}`);
  });

  test("two kinds of repetition in one do not hide where it starts", async () => {
    const pieces = [`<s3cr3t&${"amp;".repeat(9)}#${"0".repeat(3000)}`, "47;with+signs>"];
    answer = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (const piece of pieces) {
              controller.enqueue(new TextEncoder().encode(piece));
              await Bun.sleep(20);
            }
            controller.close();
          },
        }),
      );
    const response = await fetcher(base, { additions: inHeader });
    expect(await response.text()).toBe("<***>");
  });

  test("one that is being repeated without an end is given up on", async () => {
    answer = () => new Response(`s3cr3t&#${"0".repeat(3_000_000)}`);
    const response = await fetcher(base, { additions: inHeader });
    await expect(response.text()).rejects.toThrow("escapes without an end");
  });

  test("an error that says none is passed on as it is, even one that holds itself", () => {
    const error = new Error("failed");
    error.cause = { error };
    expect(createRedactor([VALUE]).error(error)).toBe(error);
  });

  test("one is sent to no other site, however the rule asks", async () => {
    seen.length = 0;
    await expect(fetcher(`${elsewhere}/`, { additions: inHeader })).rejects.toThrow(
      `FETCH_SECRET_KEY is for ${base} and is not sent to ${elsewhere}`,
    );
    expect(seen).toEqual([]);
  });

  test("one nobody has set is a failure that says what to set", async () => {
    await expect(
      fetcher(base, { additions: { headers: { "x-key": ref("NONE") } } }),
    ).rejects.toThrow("the rule needs FETCH_SECRET_NONE, which is not set where this is fetched");
  });

  test("only the rule's own additions can name one", async () => {
    // A site chooses its ETag, and gets it back.
    seen.length = 0;
    answer = () => new Response("ok");
    await fetcher(base, { headers: { "if-none-match": ref("KEY") }, additions: inHeader });
    expect(seen[0]?.headers.get("if-none-match")).toBe(ref("KEY"));
  });
});
