import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

import { createUi } from "./ui.ts";

describe("the web UI's files", () => {
  let root: string;
  let app: Hono;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "tsuzuri-ui-"));
    await mkdir(join(root, "dist/assets"), { recursive: true });
    await writeFile(join(root, "dist/index.html"), "<!doctype html><title>page</title>");
    await writeFile(join(root, "dist/assets/app-1a2b.js"), "export {};");
    await writeFile(join(root, "secret.txt"), "secret");
    app = new Hono();
    app.route("/ui", createUi(join(root, "dist")));
  });

  afterAll(() => rm(root, { recursive: true, force: true }));

  const get = (path: string) => app.fetch(new Request(`http://test${path}`));

  test("every address of the UI is its page", async () => {
    for (const path of [
      "/ui",
      "/ui/",
      "/ui/feed/1",
      "/ui/label/%E6%8A%80%E8%A1%93",
      "/ui/search?q=a",
    ]) {
      const response = await get(path);
      expect([path, response.status]).toEqual([path, 200]);
      expect(response.headers.get("content-type")).toStartWith("text/html");
      expect(await response.text()).toContain("<title>page</title>");
      // Asked for again every time, or a new build would not show.
      expect(response.headers.get("cache-control")).toBe("no-cache");
    }
  });

  test("an asset is kept for good, and one that is gone is not answered with the page", async () => {
    const script = await get("/ui/assets/app-1a2b.js");
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(script.headers.get("cache-control")).toContain("immutable");

    const gone = await get("/ui/assets/app-0000.js");
    expect(gone.status).toBe(404);
    expect(gone.headers.get("cache-control")).toBe("no-cache");
  });

  test("the page may run only the UI's own scripts", async () => {
    const policy = (await get("/ui/")).headers.get("content-security-policy") ?? "";
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain("connect-src 'self'");
  });

  test("nothing outside the build is served", async () => {
    for (const path of ["/ui/../secret.txt", "/ui/%2e%2e/secret.txt", "/ui/..%2fsecret.txt"]) {
      expect(await (await get(path)).text()).not.toContain("secret");
    }
  });

  test("without a build, says how to make one", async () => {
    const response = await createUi(join(root, "missing")).fetch(new Request("http://test/"));
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("bun run build");
  });
});
