import { join } from "node:path";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";

/**
 * The web UI: files that `bun run build` leaves in apps/web/dist, served by
 * the daemon so that there is one process to run and nothing to configure.
 *
 * Under /ui/ and not at the root, where the API is: an address of the UI can
 * then never be one of the API's, whatever either of them grows.
 */

const DIST = join(import.meta.dir, "../../web/dist");

/**
 * The page shows markup that strangers wrote, on the origin the API is on. It
 * is sanitised before it is shown (apps/web/src/article/sanitize.ts), and this
 * is what a mistake there would run into: no script but the UI's own, no
 * request but to the daemon, no form, no frame.
 *
 * Pictures and media come from anywhere, as they do in articles. Styles may be
 * inline because the components set them.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src * data:",
  "media-src *",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function createUi(dist: string = DIST) {
  const ui = new Hono();

  ui.use(async (c, next) => {
    await next();
    c.header("content-security-policy", CONTENT_SECURITY_POLICY);
    c.header("x-content-type-options", "nosniff");
    // Sites that serve the pictures are not told what is being read, or where.
    c.header("referrer-policy", "no-referrer");
    // Files under assets/ have their hash in the name. index.html names them.
    const isHashed = c.req.path.startsWith("/ui/assets/") && c.res.status === 200;
    c.header("cache-control", isHashed ? "public, max-age=31536000, immutable" : "no-cache");
  });

  ui.use(serveStatic({ root: dist, rewriteRequestPath: (path) => path.replace(/^\/ui/, "") }));

  // Every other address is a page of the UI, which finds out which by itself.
  ui.get("*", async (c) => {
    if (c.req.path.startsWith("/ui/assets/")) return c.text("not found", 404);
    const page = Bun.file(join(dist, "index.html"));
    if (!(await page.exists())) {
      return c.text(
        "The web UI is not built. Run `bun run build` in the tsuzuri directory.\n",
        404,
      );
    }
    return c.html(await page.text());
  });

  return ui;
}
