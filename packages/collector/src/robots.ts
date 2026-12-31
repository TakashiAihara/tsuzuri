/**
 * robots.txt, as RFC 9309 has it.
 *
 * Applies to pages, not to feeds: a feed is published for programs to poll,
 * and its reader subscribed to it, while a page is read here in a way its
 * publisher did not offer. The file is their way of saying whether that is
 * all right.
 */

export type RobotsRules = {
  /** Whether a path, with its query, may be fetched. */
  allows: (path: string) => boolean;
  /** Seconds the site asks to leave between requests, if it does. */
  crawlDelay: number | null;
};

export const ALLOW_ALL: RobotsRules = { allows: () => true, crawlDelay: null };

/** More than the 500 KiB a crawler has to read is not read. */
export const ROBOTS_MAX_BYTES = 512 * 1024;

type Rule = { allow: boolean; pattern: string };
type Group = { agents: string[]; rules: Rule[]; crawlDelay: number | null };

/** The name a site addresses this crawler by: `tsuzuri` for `tsuzuri/0.1 (+https://…)`. */
export function productToken(userAgent: string): string {
  return (/^[a-z\d_-]+/i.exec(userAgent.trim())?.[0] ?? "tsuzuri").toLowerCase();
}

export function parseRobots(text: string, token: string): RobotsRules {
  const groups = parseGroups(text);
  const named = groups.filter((group) => group.agents.includes(token));
  const matching = named.length > 0 ? named : groups.filter((group) => group.agents.includes("*"));
  const rules = matching.flatMap((group) => group.rules);
  const delays = matching.flatMap((group) => group.crawlDelay ?? []);

  return {
    crawlDelay: delays.length > 0 ? Math.max(...delays) : null,
    allows(path) {
      const wanted = normalizePath(path);
      let best: Rule | null = null;
      for (const rule of rules) {
        if (!matches(rule.pattern, wanted)) continue;
        // The most specific rule decides, and between equals the one that allows.
        const longer = best === null ? 1 : rule.pattern.length - best.pattern.length;
        if (longer > 0 || (longer === 0 && rule.allow)) best = rule;
      }
      return best?.allow ?? true;
    },
  };
}

function parseGroups(text: string): Group[] {
  const groups: Group[] = [];
  let current: Group | null = null;
  // Several user-agent lines in a row head one group; one after a rule heads the next.
  let inHead = false;
  for (const line of text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    const [, key, rest] = /^\s*([a-z-]+)\s*:([^#]*)/i.exec(line) ?? [];
    if (key === undefined || rest === undefined) continue;
    const value = rest.trim();
    switch (key.toLowerCase()) {
      case "user-agent": {
        if (current === null || !inHead) {
          current = { agents: [], rules: [], crawlDelay: null };
          groups.push(current);
          inHead = true;
        }
        // Theirs to name whom they like, "360Spider" or nobody.
        const agent = value.split(/[\s/]/, 1)[0]?.toLowerCase();
        if (agent) current.agents.push(agent);
        break;
      }
      case "allow":
      case "disallow": {
        inHead = false;
        // An empty one is no rule: "Disallow:" is how a site allows everything.
        if (value) {
          current?.rules.push({
            allow: key.toLowerCase() === "allow",
            pattern: normalizePath(value),
          });
        }
        break;
      }
      case "crawl-delay": {
        inHead = false;
        const seconds = Number(value);
        if (current && value && Number.isFinite(seconds) && seconds >= 0) {
          current.crawlDelay = seconds;
        }
        break;
      }
    }
  }
  return groups;
}

/**
 * One spelling for a path, so that `/日本` and `/%e6%97%a5…` are the same. What
 * is escaped because it would mean something else, as in `/a%2Fb`, stays so.
 */
function normalizePath(path: string): string {
  return path
    .replace(/%[\da-f]{2}/gi, (escaped) => {
      const character = String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
      return /[\w.~-]/.test(character) ? character : escaped.toUpperCase();
    })
    .toWellFormed()
    .replace(/[^\x21-\x7e]/gu, encodeURIComponent);
}

/**
 * `*` is any text and a `$` at the end is the end. Not turned into a regular
 * expression: the pattern is the site's, and `*a*a*a*a…` would be an expression
 * that takes for ever.
 */
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  const first = parts.shift() ?? "";
  if (!path.startsWith(first)) return false;
  let at = first.length;
  const last = anchored ? parts.pop() : undefined;
  for (const part of parts) {
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  if (!anchored) return true;
  if (last === undefined) return at === path.length;
  return path.length - last.length >= at && path.endsWith(last);
}
