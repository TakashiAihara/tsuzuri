import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";

import { FEEDS, rss, svg } from "./feeds.ts";
import { DAEMON_PORT, FEEDS_PORT } from "./ports.ts";

/**
 * The real daemon with a database and a storage of its own, subscribed to the
 * made-up feeds. Runs until it is stopped, so it is also a way to look at the
 * UI: `bun apps/web/e2e/serve.ts`, then http://127.0.0.1:8799/ui/.
 *
 * TSUZURI_E2E_DATABASE_URL names a database that may be emptied.
 */

const DATABASE_URL = process.env.TSUZURI_E2E_DATABASE_URL;
if (!DATABASE_URL) {
  console.error("TSUZURI_E2E_DATABASE_URL is not set. Everything in that database is deleted.");
  process.exit(2);
}

const feedsOrigin = `http://127.0.0.1:${FEEDS_PORT}`;
const daemonOrigin = `http://127.0.0.1:${DAEMON_PORT}`;
const startedAt = Date.now();
let ready = false;

Bun.serve({
  hostname: "127.0.0.1",
  port: FEEDS_PORT,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/ready") return new Response(null, { status: ready ? 200 : 503 });
    const feed = FEEDS.find(({ path }) => path === pathname);
    if (feed) {
      return new Response(rss(feed, feedsOrigin, startedAt), {
        headers: { "content-type": "application/rss+xml" },
      });
    }
    const picture = pathname.match(/^\/pictures\/(\d+)(?:-(\d+)x(\d+))?\.svg$/);
    if (picture) {
      const [seed = 0, width = 960, height = 540] = picture
        .slice(1)
        .map((part) => (part === undefined ? undefined : Number(part)));
      return new Response(svg(seed, width, height), {
        headers: { "content-type": "image/svg+xml" },
      });
    }
    if (pathname.startsWith("/articles/")) return new Response(`the original of ${pathname}`);
    return new Response("not found", { status: 404 });
  },
});

const sql = new SQL(DATABASE_URL, { max: 1 });
await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
await sql.close();

const directory = await mkdtemp(join(tmpdir(), "tsuzuri-e2e-"));
const daemon = Bun.spawn(["bun", join(import.meta.dir, "../../daemon/src/index.ts")], {
  env: {
    ...process.env,
    DATABASE_URL,
    TSUZURI_STORAGE: `file://${directory}/data`,
    SPOOL_DIR: `${directory}/spool`,
    PORT: String(DAEMON_PORT),
    FETCH_ALLOW_PRIVATE_TARGETS: "true",
    HOST_MIN_INTERVAL_MS: "0",
    CLUSTERING_ENABLED: "true",
  },
  stdout: "inherit",
  stderr: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    daemon.kill();
    await daemon.exited;
    process.exit(0);
  });
}
daemon.exited.then((code) => process.exit(code || 1));

const call = async (path: string, body?: unknown) => {
  const response = await fetch(`${daemonOrigin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
};

while (!(await fetch(`${daemonOrigin}/health`).catch(() => null))) await Bun.sleep(100);
for (const { path, title, labels } of FEEDS) {
  await call("/sources", { url: `${feedsOrigin}${path}`, title, labels });
}
await call("/ingest/run?all=true");
ready = true;
console.error(`ready: ${daemonOrigin}/ui/`);
