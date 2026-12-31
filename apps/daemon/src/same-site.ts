import type { MiddlewareHandler } from "hono";

/**
 * Refuse a change that a page of another site makes through the reader's
 * browser.
 *
 * The daemon asks for no password: who can reach it may use it. But a browser
 * on this machine reaches it on behalf of every page it has open, and a page
 * may send a POST anywhere without being asked first. It cannot read the
 * answer, but the articles are marked read all the same.
 *
 * A browser says where a request comes from, and a page cannot change that. The
 * CLI, the MCP server and curl say nothing, and are let through.
 *
 * Not covered: a site that points its own name at this address (DNS
 * rebinding). To the browser, and here, it is then the daemon's own page.
 */
export const refuseCrossSiteWrites: MiddlewareHandler = async (c, next) => {
  if (c.req.method === "GET" || c.req.method === "HEAD" || fromSameSite(c.req.raw)) {
    return next();
  }
  return c.json({ error: "refused: this request comes from a page of another site" }, 403);
};

function fromSameSite(request: Request): boolean {
  // Sent on secure origins and localhost only, so its absence says nothing.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null) return site === "same-origin" || site === "none";

  const origin = request.headers.get("origin");
  if (origin === null) return true;
  // A proxy in front may have put its own name into Host.
  const hosts = [request.headers.get("host"), request.headers.get("x-forwarded-host")];
  return (
    URL.canParse(origin) && hosts.some((host) => host !== null && names(host, new URL(origin)))
  );
}

/** Whether a Host header names an origin. Some proxies leave the port out of it. */
function names(host: string, origin: URL): boolean {
  const address = `${origin.protocol}//${host}`;
  if (!URL.canParse(address)) return false;
  const named = new URL(address);
  return named.host === origin.host || (named.host === host && host === origin.hostname);
}
