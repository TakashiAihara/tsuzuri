import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { refuseCrossSiteWrites } from "./same-site.ts";

const app = new Hono();
app.use(refuseCrossSiteWrites);
app.all("/x", (c) => c.text("done"));

const status = async (method: string, headers: Record<string, string>) =>
  (await app.fetch(new Request("http://reader.example:8787/x", { method, headers }))).status;

describe("refuseCrossSiteWrites", () => {
  test("lets clients through that are not browsers", async () => {
    expect(await status("POST", {})).toBe(200);
    expect(await status("DELETE", {})).toBe(200);
  });

  test("lets the page of this daemon through", async () => {
    const host = "reader.example:8787";
    expect(await status("POST", { "sec-fetch-site": "same-origin" })).toBe(200);
    // Plain http on a home network: the browser leaves sec-fetch-site out.
    expect(await status("POST", { host, origin: `http://${host}` })).toBe(200);
  });

  test("lets the page through behind a proxy that rewrites Host", async () => {
    expect(
      await status("POST", {
        host: "127.0.0.1:8787",
        "x-forwarded-host": "reader.example",
        origin: "https://reader.example",
      }),
    ).toBe(200);
  });

  test("does not mind a port that a proxy left out or spelled out", async () => {
    const via = (host: string, origin: string) => status("POST", { host, origin });
    expect(await via("nas.example", "http://nas.example:8080")).toBe(200);
    expect(await via("reader.example:443", "https://reader.example")).toBe(200);
    expect(await via("nas.example:9000", "http://nas.example:8080")).toBe(403);
    expect(await via("nas.example", "http://other.example:8080")).toBe(403);
  });

  test("refuses a page of another site", async () => {
    const host = "reader.example:8787";
    expect(await status("POST", { "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await status("POST", { "sec-fetch-site": "same-site" })).toBe(403);
    expect(await status("POST", { host, origin: "https://evil.example" })).toBe(403);
    // What a sandboxed frame sends.
    expect(await status("POST", { host, origin: "null" })).toBe(403);
  });

  test("does not get in the way of reading", async () => {
    expect(await status("GET", { "sec-fetch-site": "cross-site" })).toBe(200);
  });
});
