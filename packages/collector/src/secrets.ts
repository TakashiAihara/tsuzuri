import { fillSecrets, type RequestAdditions, secretReferences } from "@tsuzuri/core";

import { signS3Get } from "./s3-signature.ts";

/** A value from the environment of whoever fetches, and the one site it is for. */
export type FetchSecret = { value: string; origin: string };
export type FetchSecrets = ReadonlyMap<string, FetchSecret>;

const PREFIX = "FETCH_SECRET_";
const ORIGIN_SUFFIX = "_ORIGIN";
const SHORTEST = 6;

/**
 * Secrets for rules, from pairs of variables: `FETCH_SECRET_GITHUB` with the
 * value and `FETCH_SECRET_GITHUB_ORIGIN` with the site it may be sent to.
 *
 * The site is not optional. Anyone who can add a subscription can write a rule
 * that sends `${GITHUB}` to a server of their own, and whoever runs this may
 * well have let an agent add subscriptions.
 */
export function fetchSecretsFromEnv(env: Record<string, string | undefined>): FetchSecrets {
  const secrets = new Map<string, FetchSecret>();
  const wrong: string[] = [];
  for (const [variable, value] of Object.entries(env)) {
    if (!variable.startsWith(PREFIX) || !value) continue;
    if (variable.endsWith(ORIGIN_SUFFIX)) {
      if (!env[variable.slice(0, -ORIGIN_SUFFIX.length)])
        wrong.push(`${variable} is for no secret, and no secret's name ends in ${ORIGIN_SUFFIX}`);
      continue;
    }
    const name = variable.slice(PREFIX.length);
    const site = env[`${variable}${ORIGIN_SUFFIX}`];
    const origin = site && URL.canParse(site) ? new URL(site).origin : null;
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
      wrong.push(`${variable}: a name is capitals, digits and underscores`);
    } else if (!origin || origin === "null") {
      wrong.push(`${variable} needs ${variable}${ORIGIN_SUFFIX}, such as https://api.example.com`);
    } else if (/[^\x21-\x7e]/.test(value)) {
      wrong.push(`${variable} has characters that cannot be sent`);
    } else if (value.length < SHORTEST) {
      // It is blanked out wherever a site repeats it, which "1" would make a mess of.
      wrong.push(`${variable} is too short to be a secret`);
    } else {
      secrets.set(name, { value, origin });
    }
  }
  // Never with a value in it: this ends up in a log.
  if (wrong.length > 0) throw new Error(`invalid configuration: ${wrong.join("; ")}`);
  return secrets;
}

/** What is sent for a rule's additions, and what may be said about it. */
export type FilledRequest = {
  /** With the secrets in it. Goes to the network and nowhere else. */
  url: string;
  /** The same for messages and for whoever asks where an answer came from. */
  shownUrl: string;
  /** Headers with a secret in them, which only its own site gets. */
  secretHeaders: Headers;
  /** The rest, which a redirect may take elsewhere. */
  plainHeaders: Headers;
  /** The headers that sign a request to an address on its own site. */
  sign: (target: string) => Record<string, string>;
  redactor: Redactor;
};

export function fillRequest(
  url: string,
  { headers = {}, query = {}, signature }: RequestAdditions,
  secrets: FetchSecrets,
): FilledRequest {
  const { origin } = new URL(url);
  const used = new Set<string>();
  const secretOf = (name: string): string => {
    const secret = secrets.get(name);
    if (!secret) {
      throw new Error(`the rule needs ${PREFIX}${name}, which is not set where this is fetched`);
    }
    if (secret.origin !== origin) {
      throw new Error(`${PREFIX}${name} is for ${secret.origin} and is not sent to ${origin}`);
    }
    return secret.value;
  };
  const lookUp = (name: string): string => {
    const value = secretOf(name);
    used.add(value);
    return value;
  };
  // Not among the used ones: what signs a request is not sent, so no answer can
  // repeat it, and a file that is not text could not be searched for it.
  const credentials = signature && {
    region: signature.region,
    accessKeyId: fillSecrets(signature.accessKeyId, secretOf),
    secretAccessKey: fillSecrets(signature.secretAccessKey, secretOf),
  };

  const secretHeaders = new Headers();
  const plainHeaders = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    const target = secretReferences(value).length > 0 ? secretHeaders : plainHeaders;
    target.set(name, fillSecrets(value, lookUp));
  }
  return {
    url: withQuery(url, query, lookUp),
    shownUrl: withQuery(url, query, () => HIDDEN),
    secretHeaders,
    plainHeaders,
    sign: (target) => (credentials ? signS3Get(target, credentials, new Date()) : {}),
    redactor: createRedactor([...used]),
  };
}

/**
 * The address with the rule's parameters, in the place of any of the same name.
 * Not by `searchParams`, which writes all of them anew: `%20` becomes `+` and
 * `?flag` becomes `?flag=`, and an address that is signed no longer fits.
 */
function withQuery(
  url: string,
  query: Record<string, string>,
  lookUp: (name: string) => string,
): string {
  const result = new URL(url);
  const added = Object.entries(query);
  if (added.length === 0) return result.toString();
  const names = new Set(added.map(([name]) => name));
  const kept = result.search
    .slice(1)
    .split("&")
    .filter(
      (part) =>
        part !== "" && ![...new URLSearchParams(part).keys()].some((name) => names.has(name)),
    );
  const written = added.map(([name, value]) =>
    new URLSearchParams([[name, fillSecrets(value, lookUp)]]).toString(),
  );
  result.search = [...kept, ...written].join("&");
  return result.toString();
}

const HIDDEN = "***";

/** Takes the secrets of one request out of whatever comes back. */
export type Redactor = {
  /** Whether there is anything to take out at all. */
  active: boolean;
  found: (text: string) => boolean;
  text: (text: string) => string;
  /** The same for an error, with all that hangs on it. */
  error: (error: unknown) => unknown;
  /** The same for an answer, whose URL is then the one given. */
  response: (response: Response, shownUrl: string) => Response;
};

/** The names HTML has for the characters of a key that are no letters or digits. */
const NAMED: Record<string, string> = {
  "!": "excl",
  '"': "quot|QUOT",
  "#": "num",
  $: "dollar",
  "%": "percnt",
  "&": "amp|AMP",
  "'": "apos",
  "(": "lpar",
  ")": "rpar",
  "*": "ast|midast",
  "+": "plus",
  ",": "comma",
  ".": "period",
  "/": "sol",
  ":": "colon",
  ";": "semi",
  "<": "lt|LT",
  "=": "equals",
  ">": "gt|GT",
  "?": "quest",
  "@": "commat",
  "[": "lsqb|lbrack",
  "\\": "bsol",
  "]": "rsqb|rbrack",
  "^": "Hat",
  _: "lowbar|UnderBar",
  "`": "grave|DiacriticalGrave",
  "{": "lcub|lbrace",
  "|": "verbar|vert|VerticalLine",
  "}": "rcub|rbrace",
};
/** How a reference starts. Its own "&" may be escaped as well, by JSON or by HTML. */
const REFERENCE = "(?:&|\\\\u0026)(?:amp;)*";
/**
 * What can be repeated in one character without an end: the escaping of "%" and
 * "&", and the zeros before a number.
 */
const REPEATED =
  /%(?:25){9,}|(?:(?:&|\\u0026)(?:amp;)*|amp;)#[xX]?0{9,}|(?:&|\\u0026)(?:amp;){9,}/g;
/** No way of writing one character below is longer, such a repetition aside. */
const LONGEST_CHARACTER = 64;
/** More than this beyond a secret is not kept waiting for a repetition to end. */
const MOST_HELD = 100_000;

/**
 * Where a text can be cut so that a secret that goes on after its end is not:
 * `length` from the end, not counting what is only repetition.
 */
function beforeTheLast(length: number, text: string): number {
  let left = length;
  let end = text.length;
  for (const { 0: run, index } of [...text.matchAll(REPEATED)].toReversed()) {
    const after = end - (index + run.length);
    if (after >= left) break;
    left -= after;
    end = index;
  }
  return Math.max(0, end - left);
}

/**
 * One character of a secret in every way a site may write it back: as it is,
 * in a URL, in JSON, in HTML. Taken out before anything is parsed, because
 * after that `\u002B` is a plus again.
 */
function writtenCharacter(character: string): string {
  const code = character.charCodeAt(0);
  const hex = code
    .toString(16)
    .padStart(2, "0")
    .replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
  const ways = [
    `\\\\{0,8}${RegExp.escape(character)}`,
    `%(?:25)*${hex}`,
    `\\\\{1,8}u00${hex}`,
    `${REFERENCE}#[xX]0*${hex};?`,
    `${REFERENCE}#0*${code};?`,
  ];
  const name = NAMED[character];
  if (name) ways.push(`${REFERENCE}(?:${name});?`);
  return `(?:${ways.join("|")})`;
}

export function createRedactor(secrets: readonly string[]): Redactor {
  const longestFirst = secrets.toSorted((a, b) => b.length - a.length);
  const pattern = new RegExp(
    // Without a secret, what matches nothing.
    longestFirst.map((secret) => [...secret].map(writtenCharacter).join("")).join("|") || "(?!)",
    "g",
  );
  const active = secrets.length > 0;
  const text = (value: string) => value.replace(pattern, HIDDEN);
  const found = (value: string) => value.search(pattern) >= 0;

  /** Whether no text in it, or in what it holds, says a secret. */
  const isClean = (thrown: unknown): boolean => {
    // Grows while it is gone through, and holds nothing twice.
    const held = new Set<unknown>([thrown]);
    try {
      for (const value of held) {
        if (typeof value === "string" && found(value)) return false;
        if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) continue;
        const names = Reflect.ownKeys(value);
        if (value instanceof Map || value instanceof Set) for (const one of value) held.add(one);
        if (value instanceof URL) held.add(value.href);
        // A DOMException has these from its prototype.
        if (value instanceof Error) names.push("name", "message", "stack", "cause");
        for (const name of names) held.add(name).add((value as Record<PropertyKey, unknown>)[name]);
      }
    } catch {
      // One that does not let itself be looked through may hold anything.
      return false;
    }
    return true;
  };

  const error = (value: unknown): unknown => {
    if (!active || isClean(value)) return value;
    // Anything can be thrown.
    if (typeof value === "string") return new Error(text(value));
    if (!(value instanceof Error)) return new Error("failed, with a secret in what was thrown");
    // Another one, because Bun's own cannot be changed, and because it puts the
    // URL in more places than the message.
    const clean = new Error(text(value.message));
    clean.name = text(value.name);
    return clean;
  };

  /** Piece by piece, so that whoever reads it can still stop at a size. */
  const body = (source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
    const reader = source.getReader();
    // As much of the end as may be the start of a secret that goes on in the
    // next piece.
    const held = (longestFirst[0]?.length ?? 0) * LONGEST_CHARACTER;
    // Byte for byte whatever the encoding is. Secrets are ASCII.
    let rest = "";
    const take = (length: number): Uint8Array => {
      let ready = "";
      let at = 0;
      for (const match of rest.matchAll(pattern)) {
        if (match.index >= length) break;
        ready += rest.slice(at, match.index) + HIDDEN;
        at = match.index + match[0].length;
      }
      if (at < length) {
        ready += rest.slice(at, length);
        at = length;
      }
      rest = rest.slice(at);
      return new Uint8Array(Buffer.from(ready, "latin1"));
    };
    return new ReadableStream({
      async pull(controller) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              if (rest) controller.enqueue(take(rest.length));
              controller.close();
              return;
            }
            // Two bytes to a letter, where a secret would go by unseen.
            if (value.includes(0)) {
              throw new Error(
                "an answer that is not text, or in UTF-16, is not read when a secret was sent for it",
              );
            }
            rest += Buffer.from(value).toString("latin1");
            const length = beforeTheLast(held, rest);
            if (length > 0) {
              controller.enqueue(take(length));
              return;
            }
            if (rest.length > held + MOST_HELD) {
              throw new Error("an answer that escapes without an end is not read");
            }
          }
        } catch (cause) {
          // An answer that breaks off says which URL it was.
          controller.error(error(cause));
          await reader.cancel().catch(() => {});
        }
      },
      cancel: (reason) => reader.cancel(reason),
    });
  };

  const response = (answer: Response, shownUrl: string): Response => {
    if (!active) return answer;
    const headers = new Headers();
    for (const [name, value] of answer.headers) {
      // The body below is not compressed any more, nor as long.
      if (name === "content-encoding" || name === "content-length") continue;
      headers.set(name, text(value));
    }
    const empty = [204, 205, 304].includes(answer.status) || answer.body === null;
    const clean = new Response(empty ? null : body(answer.body as ReadableStream<Uint8Array>), {
      status: answer.status,
      headers,
    });
    Object.defineProperty(clean, "url", { value: shownUrl });
    return clean;
  };

  return { active, found, text, error, response };
}
