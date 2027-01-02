import { setTimeout as sleep } from "node:timers/promises";
import type { RequestAdditions } from "@tsuzuri/core";
import { createDeadline, type Deadline } from "./deadline.ts";
import { checkFetchTarget } from "./fetch-target.ts";
import { readBody } from "./read-body.ts";
import {
  ALLOW_ALL,
  parseRobots,
  productToken,
  ROBOTS_MAX_BYTES,
  type RobotsRules,
} from "./robots.ts";
import { type FetchSecrets, type FilledRequest, fillRequest } from "./secrets.ts";

/**
 * The HTTP client every source is given.
 *
 * Sources never call global fetch directly, so that identification, timeouts
 * and per-host politeness cannot be forgotten in one implementation and
 * present in another. This matters more for a tool other people run than for a
 * personal script: a misbehaving reader looks like an attack to the site owner.
 */

export type FetcherOptions = {
  userAgent: string;
  /** For the requests themselves; waiting for a host's turn is not counted. */
  timeoutMs: number;
  /** Minimum gap between two requests to the same host. */
  hostMinIntervalMs: number;
  /** Permit loopback and private targets. See checkFetchTarget. */
  allowPrivateTargets?: boolean;
  /** Injected by tests, which have to fetch loopback to test anything. */
  checkTarget?: (url: string) => Promise<{ ok: boolean; reason?: string }>;
  /** Values that rules name and never contain. None if left out. */
  secrets?: FetchSecrets;
  /** Hops followed before giving up. */
  maxRedirects?: number;
};

/** Enough for the usual http-to-https and www hops, short of a loop. */
const DEFAULT_MAX_REDIRECTS = 5;

export class BlockedTargetError extends Error {
  constructor(url: string, reason: string) {
    super(`refusing to fetch ${url}: ${reason}`);
    this.name = "BlockedTargetError";
  }
}

/** The site's robots.txt asks crawlers to leave the page alone. */
export class RobotsDisallowedError extends Error {
  constructor(url: string, token: string) {
    const { origin, pathname } = new URL(url);
    super(`${origin}/robots.txt does not allow ${token} to fetch ${pathname}`);
    this.name = "RobotsDisallowedError";
  }
}

/** How long what a robots.txt said is believed. RFC 9309 allows a day at most. */
const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;
/** A robots.txt that could not be read is asked for again sooner. */
const ROBOTS_RETRY_MS = 5 * 60 * 1000;
/**
 * The longest crawl-delay that is kept to. A page is read once an hour or so
 * anyway; what a longer wait would hold up is every other subscription.
 */
const MAX_CRAWL_DELAY_MS = 30_000;

export type FetcherInit = RequestInit & {
  /** Ask the robots.txt of every site on the way first, and keep to it. */
  robots?: boolean;
  /** Wait for the host's turn, which is how it is unless this is `false`. */
  inTurn?: boolean;
  /** What the subscription's rule adds. Only in here `${NAME}` is a secret. */
  additions?: RequestAdditions;
  /** The caller's own time limit, held while the request waits for its turn. */
  deadline?: Deadline;
};

export type Fetcher = (url: string, init?: FetcherInit) => Promise<Response>;

export function createFetcher(options: FetcherOptions): Fetcher {
  type Host = {
    /** When the last request went out. */
    lastAt: number;
    /** The end of the line behind it. */
    line: Promise<void>;
    /**
     * What the robots.txt of each of its origins asks for. `http:` and `https:`
     * are two files and one machine, so the longest counts.
     */
    delays: Map<string, number>;
  };
  const hosts = new Map<string, Host>();
  const hostOf = (host: string): Host => {
    let state = hosts.get(host);
    if (!state) {
      state = {
        lastAt: Number.NEGATIVE_INFINITY,
        line: Promise.resolve(),
        delays: new Map(),
      };
      hosts.set(host, state);
    }
    return state;
  };

  /**
   * Resolves when a request to the host may go out, one caller at a time.
   *
   * A caller that is given up on while it waits steps out without using its
   * turn. Nothing is left running once nobody waits, which would keep a
   * finished `tsuzuri collect` alive.
   */
  async function waitForTurn(host: string, signal: AbortSignal): Promise<void> {
    const state = hostOf(host);
    /** The distance between two requests. */
    const interval = () => Math.max(options.hostMinIntervalMs, ...state.delays.values());
    if (interval() <= 0) {
      // Noted all the same: the site's robots.txt may set a distance later.
      state.lastAt = performance.now();
      return;
    }
    const turn = state.line.then(async () => {
      // Not Date.now(): a clock set back would hold the host for that long.
      const wait = state.lastAt + interval() - performance.now();
      if (wait > 0) await sleep(wait, undefined, { signal }).catch(() => {});
      if (!signal.aborted) state.lastAt = performance.now();
    });
    state.line = turn;
    await turn;
  }

  const checkTarget =
    options.checkTarget ??
    ((target: string) =>
      checkFetchTarget(target, { allowPrivate: options.allowPrivateTargets ?? false }));

  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  const token = productToken(options.userAgent);

  /** What a robots.txt says, or why nobody knows. Kept until `until`. */
  type Known = { until: number } & ({ rules: RobotsRules } | { unreachable: string });
  const robotsOf = new Map<string, Known>();
  const asking = new Map<string, Promise<void>>();

  /**
   * One request, with its redirects. Answers with where it ended as well,
   * because the response's own idea of that may have a secret in it.
   *
   * Redirects are followed here rather than by fetch, because every hop is a
   * new decision about where this daemon will send a request. `redirect:
   * "follow"` would let a public URL land on a private one with nothing
   * looking at the destination, which makes the subscribe-time check
   * decorative.
   */
  async function send(
    { url, shownUrl, secretHeaders, sign, redactor }: Omit<FilledRequest, "plainHeaders">,
    init: RequestInit & { headers: Headers },
    { robots, inTurn }: { robots: boolean; inTurn: boolean },
    signal: AbortSignal,
    deadlines: Deadline[],
  ): Promise<{ response: Response; shownUrl: string }> {
    const { origin } = new URL(url);
    let target = url;
    let shown = shownUrl;
    for (let hop = 0; ; hop += 1) {
      const allowed = await checkTarget(target);
      if (!allowed.ok) throw new BlockedTargetError(shown, allowed.reason ?? "not permitted");
      if (robots) await askRobots(target, shown, signal, deadlines);

      const { host } = new URL(target);
      if (inTurn) await held(deadlines, () => waitForTurn(host, signal));
      else hostOf(host).lastAt = performance.now();
      // A credential is for the site the rule names. Where that site sends us
      // on to somebody else's, it stays behind.
      const headers = new Headers(init.headers);
      if (new URL(target).origin === origin) {
        for (const [name, value] of secretHeaders) headers.set(name, value);
        for (const [name, value] of Object.entries(sign(target))) headers.set(name, value);
      }
      const response = await fetch(target, { ...init, headers, signal, redirect: "manual" });

      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) {
        return { response, shownUrl: shown };
      }

      // Whatever happens next, this response's body is not going to be read.
      // Releasing it only on the happy path leaks a stream on every redirect
      // that is refused or over the limit.
      try {
        if (hop >= maxRedirects) {
          throw new TooManyRedirectsError(
            `too many redirects fetching ${shownUrl} (stopped at ${shown})`,
          );
        }
        target = new URL(location, target).toString();
        shown = redactor.text(target);
        // Sites that move like to send everything along, the key as well.
        if (new URL(target).origin !== origin && redactor.found(target)) {
          throw new Error(
            `${shownUrl} leads to ${new URL(shown).origin} with a secret in the address, ` +
              "and is not followed there; subscribe to the new address if it is right",
          );
        }
      } finally {
        await response.body?.cancel().catch(() => {});
      }
    }
  }

  /** Throws unless the site's robots.txt lets this crawler fetch the URL. */
  async function askRobots(
    url: string,
    shownUrl: string,
    signal: AbortSignal,
    deadlines: Deadline[],
  ): Promise<void> {
    const { origin, pathname, search } = new URL(url);
    let known = robotsOf.get(origin);
    while (!known || known.until <= performance.now()) {
      signal.throwIfAborted();
      const other = asking.get(origin);
      if (other) {
        // Somebody else's request, on their time and with their signal: when it
        // comes to nothing the next in line asks.
        await held(deadlines, () => settledOrAborted(other, signal));
      } else {
        const own = readRobots(origin, signal, deadlines).then((read) => {
          robotsOf.set(origin, read);
        });
        asking.set(
          origin,
          own.catch(() => {}),
        );
        try {
          await own;
        } finally {
          asking.delete(origin);
        }
      }
      known = robotsOf.get(origin);
    }
    if ("unreachable" in known) {
      throw new Error(`${origin}/robots.txt could not be read: ${known.unreachable}`);
    }
    if (!known.rules.allows(pathname + search)) throw new RobotsDisallowedError(shownUrl, token);
  }

  /**
   * No robots.txt is permission; one that cannot be had is not, because it may
   * be there and say no.
   */
  async function readRobots(
    origin: string,
    signal: AbortSignal,
    deadlines: Deadline[],
  ): Promise<Known> {
    const until = (ms: number) => performance.now() + ms;
    const unreachable = (reason: string): Known => ({
      unreachable: reason,
      until: until(ROBOTS_RETRY_MS),
    });
    try {
      const { response } = await send(
        fillRequest(`${origin}/robots.txt`, {}, NO_SECRETS),
        {
          headers: new Headers({
            "user-agent": options.userAgent,
            accept: "text/plain, */*;q=0.8",
          }),
        },
        { robots: false, inTurn: true },
        signal,
        deadlines,
      );
      if (response.status >= 500 || response.status === 429) {
        await response.body?.cancel().catch(() => {});
        return unreachable(`HTTP ${response.status}`);
      }
      let text = "";
      if (response.ok) {
        const { bytes, complete } = await readBody(response, ROBOTS_MAX_BYTES);
        text = new TextDecoder().decode(bytes);
        // `Disallow: /private` cut to `Disallow: /` would close the whole site.
        if (!complete) text = text.slice(0, Math.max(text.lastIndexOf("\n"), 0));
      }
      if (!response.ok) await response.body?.cancel().catch(() => {});
      const rules = parseRobots(text, token);
      hostOf(new URL(origin).host).delays.set(
        origin,
        Math.min((rules.crawlDelay ?? 0) * 1000, MAX_CRAWL_DELAY_MS),
      );
      return { rules, until: until(ROBOTS_TTL_MS) };
    } catch (error) {
      // Given up on by whoever asked, which says nothing about the site. Out of
      // time does: kept to itself, everyone in line would wait as long again,
      // one after the other.
      if (signal.aborted && signal.reason?.name !== "TimeoutError") throw error;
      // RFC 9309, 2.3.1.2: after five redirects it counts as one that is not
      // there. It is sites without one that send every address in circles.
      if (error instanceof TooManyRedirectsError) {
        return { rules: ALLOW_ALL, until: until(ROBOTS_TTL_MS) };
      }
      return unreachable(error instanceof Error ? error.message : String(error));
    }
  }

  return async function fetcher(
    url,
    { deadline: outer, robots = false, inTurn = true, additions = {}, ...init } = {},
  ) {
    const request = fillRequest(url, additions, options.secrets ?? NO_SECRETS);
    const headers = new Headers(init.headers);
    for (const [name, value] of request.plainHeaders) headers.set(name, value);
    headers.set("user-agent", options.userAgent);
    // Feeds are usually gzip-friendly XML and often large.
    if (!headers.has("accept")) {
      headers.set(
        "accept",
        "application/atom+xml, application/rss+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8",
      );
    }

    // Combine our timeout with any caller signal so a shutdown still aborts.
    // One budget for the whole redirect chain, not per hop.
    const own = createDeadline(options.timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, own.signal]) : own.signal;
    const deadlines = outer ? [own, outer] : [own];
    try {
      const sent = await send(request, { ...init, headers }, { robots, inTurn }, signal, deadlines);
      return request.redactor.response(sent.response, sent.shownUrl);
    } catch (error) {
      throw request.redactor.error(error);
    }
  };
}

const NO_SECRETS: FetchSecrets = new Map();

class TooManyRedirectsError extends Error {}

/** Do something that takes time the site is not to blame for. */
async function held<T>(deadlines: Deadline[], work: () => Promise<T>): Promise<T> {
  for (const deadline of deadlines) deadline.hold();
  try {
    return await work();
  } finally {
    for (const deadline of deadlines) deadline.resume();
  }
}

/** Waits for `work`, but not past the signal. */
function settledOrAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done);
    work.then(done, done);
  });
}
