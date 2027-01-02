/**
 * What the CLI and the MCP server send so that whatever stands in front of the
 * daemon lets them through. The daemon itself asks for nothing.
 *
 * A command rather than a token, because what guards a service in the cloud
 * gives out tokens that last an hour, and knows how to make the next one.
 */

/** Well under the hour that such tokens last. */
const KEEP_MS = 10 * 60_000;

/** A command that asks a person something would otherwise hold up everything. */
const TIMEOUT_MS = 30_000;

/** Far more than a token, for a command that goes on printing. */
const MAX_LENGTH = 64 * 1024;

export type Authorization = Record<string, string>;

/**
 * The headers for the next request. Rejects when the command does not work.
 * After a refusal, `refused` is what was sent: the command may have printed a
 * token with little time left. Requests refused together share the next one.
 */
export type Authorize = (options?: { refused?: Authorization }) => Promise<Authorization>;

/** From TSUZURI_TOKEN_COMMAND, a shell command that prints a bearer token. Nothing without one. */
export function authorizeWith(
  command: string | undefined,
  now: () => number = Date.now,
  timeoutMs = TIMEOUT_MS,
): Authorize | undefined {
  if (!command) return undefined;
  type Kept = { headers: Promise<Authorization>; printed?: Authorization; until: number };
  let kept: Kept | null = null;
  return ({ refused } = {}) => {
    if (!kept || now() >= kept.until || (refused && kept.printed === refused)) {
      const made: Kept = { headers: run(command, timeoutMs), until: now() + KEEP_MS };
      kept = made;
      made.headers.then(
        (headers) => {
          made.printed = headers;
        },
        // A failure is for whoever asked now, not for everybody for ten minutes.
        () => {
          if (kept === made) kept = null;
        },
      );
    }
    return kept.headers;
  };
}

async function run(command: string, timeoutMs: number): Promise<Authorization> {
  // stdin is the protocol of the MCP server, and stderr is for a person. A
  // group of its own, so that what the shell starts can be ended with it.
  const child = Bun.spawn(["sh", "-c", command], {
    stdin: "ignore",
    stderr: "inherit",
    detached: true,
  });
  // On the wait and not on the process: whatever left the group still holds
  // the output open.
  const output = child.stdout.getReader();
  let timer: Timer | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("TSUZURI_TOKEN_COMMAND took too long")), timeoutMs);
  });
  let token = "";
  try {
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await Promise.race([output.read(), late]);
      if (done) break;
      token += decoder.decode(value, { stream: true });
      if (token.length > MAX_LENGTH) throw new Error("TSUZURI_TOKEN_COMMAND printed too much");
    }
    // What is left of a character that was cut short: not a token either.
    token += decoder.decode();
    const code = await Promise.race([child.exited, late]);
    if (code !== 0) throw new Error(`TSUZURI_TOKEN_COMMAND ended with exit code ${code}`);
    token = token.trim();
    // Never the output itself: it may be most of a token.
    if (!/^[\x21-\x7e]+$/.test(token)) {
      throw new Error("TSUZURI_TOKEN_COMMAND did not print one token");
    }
    return { authorization: `Bearer ${token}` };
  } catch (error) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // All of them ended meanwhile.
    }
    // Nor does one that left the group keep this process from ending.
    child.unref();
    output.cancel().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
