import { fillSecrets, type RequestAdditions, secretReferences } from "@tsuzuri/core";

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
        wrong.push(`${variable} is for no secret`);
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
  /** The same for messages, robots.txt and whoever asks where an answer came from. */
  shownUrl: string;
  /** Headers with a secret in them, which only its own site gets. */
  secretHeaders: Headers;
  /** The rest, which a redirect may take elsewhere. */
  plainHeaders: Headers;
  /** The secrets in every way a site may write them back, longest first. */
  written: readonly string[];
};

export function fillRequest(
  url: string,
  { headers = {}, query = {} }: RequestAdditions,
  secrets: FetchSecrets,
): FilledRequest {
  const { origin } = new URL(url);
  const used = new Set<string>();
  const lookUp = (name: string): string => {
    const secret = secrets.get(name);
    if (!secret) {
      throw new Error(`the rule needs ${PREFIX}${name}, which is not set where this is fetched`);
    }
    if (secret.origin !== origin) {
      throw new Error(`${PREFIX}${name} is for ${secret.origin} and is not sent to ${origin}`);
    }
    used.add(secret.value);
    return secret.value;
  };

  const secretHeaders = new Headers();
  const plainHeaders = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    const target = secretReferences(value).length > 0 ? secretHeaders : plainHeaders;
    target.set(name, fillSecrets(value, lookUp));
  }
  const filled = new URL(url);
  const shown = new URL(url);
  for (const [name, value] of Object.entries(query)) {
    filled.searchParams.set(name, fillSecrets(value, lookUp));
    shown.searchParams.set(
      name,
      fillSecrets(value, () => "***"),
    );
  }

  // As the value is written in a header, in a URL and in JSON.
  const written = [...used].flatMap((value) => [
    value,
    encodeURIComponent(value),
    new URLSearchParams({ v: value }).toString().slice(2),
    value.replaceAll("/", "\\/"),
  ]);
  return {
    url: filled.toString(),
    shownUrl: shown.toString(),
    secretHeaders,
    plainHeaders,
    written: [...new Set(written)].sort((a, b) => b.length - a.length),
  };
}

export function redact(text: string, written: readonly string[]): string {
  return written.reduce((rest, value) => rest.replaceAll(value, "***"), text);
}

/**
 * The answer as the rest of the program may see it.
 *
 * What is fetched is stored, and an API that is given a key in the URL likes to
 * answer with that URL: in its links, in an error. So nothing past this point
 * has a secret in it, wherever the site put it.
 */
export function withoutSecrets(
  response: Response,
  shownUrl: string,
  written: readonly string[],
): Response {
  if (written.length === 0) return response;
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    // The body below is not compressed any more, nor as long.
    if (name === "content-encoding" || name === "content-length") continue;
    headers.set(name, redact(value, written));
  }
  const empty = response.status === 204 || response.status === 304;
  const clean = new Response(empty ? null : response.body?.pipeThrough(redactor(written)), {
    status: response.status,
    headers,
  });
  Object.defineProperty(clean, "url", { value: shownUrl });
  return clean;
}

/** Piece by piece, so that whoever reads it can still stop at a size. */
function redactor(written: readonly string[]): TransformStream<Uint8Array, Uint8Array> {
  // One less than the longest: that much may be the start of a secret that the
  // next piece ends.
  const held = (written[0]?.length ?? 1) - 1;
  // Byte for byte whatever the encoding is. Secrets are ASCII.
  let rest = "";
  return new TransformStream({
    transform(chunk, controller) {
      rest = redact(rest + Buffer.from(chunk).toString("latin1"), written);
      const ready = rest.length - held;
      if (ready <= 0) return;
      controller.enqueue(new Uint8Array(Buffer.from(rest.slice(0, ready), "latin1")));
      rest = rest.slice(ready);
    },
    flush(controller) {
      if (rest) controller.enqueue(new Uint8Array(Buffer.from(rest, "latin1")));
    },
  });
}

/** Everything an error says: Bun, for one, puts the URL in a property as well. */
export function redactError(error: unknown, written: readonly string[]): unknown {
  if (written.length === 0 || !(error instanceof Error)) return error;
  const fields = error as unknown as Record<string, unknown>;
  for (const name of new Set(["message", "stack", ...Object.getOwnPropertyNames(error)])) {
    const value = fields[name];
    if (typeof value !== "string") continue;
    Object.defineProperty(error, name, {
      value: redact(value, written),
      configurable: true,
      writable: true,
    });
  }
  redactError(error.cause, written);
  return error;
}
