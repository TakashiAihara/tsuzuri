/**
 * What the CLI and the MCP server send so that whatever stands in front of the
 * daemon lets them through. The daemon itself asks for nothing.
 *
 * A command rather than a token, because what guards a service in the cloud
 * gives out tokens that last an hour, and knows how to make the next one.
 */

/** Well under the hour that such tokens last. */
const KEEP_MS = 10 * 60_000;

/** The headers for the next request. Rejects when the command does not work. */
export type Authorize = () => Promise<Record<string, string>>;

/** From TSUZURI_TOKEN_COMMAND, a shell command that prints a bearer token. */
export function authorizeWith(
  command: string | undefined,
  now: () => number = Date.now,
): Authorize {
  if (!command) return async () => ({});
  let kept: { headers: Promise<Record<string, string>>; until: number } | null = null;
  return () => {
    if (!kept || now() >= kept.until) {
      const made = { headers: run(command), until: now() + KEEP_MS };
      kept = made;
      // A failure is for whoever asked now, not for everybody for ten minutes.
      made.headers.catch(() => {
        if (kept === made) kept = null;
      });
    }
    return kept.headers;
  };
}

async function run(command: string): Promise<Record<string, string>> {
  // stdin is the protocol of the MCP server, and stderr is for a person.
  const process = Bun.spawn(["sh", "-c", command], { stdin: "ignore", stderr: "inherit" });
  const token = (await new Response(process.stdout).text()).trim();
  const code = await process.exited;
  if (code !== 0) throw new Error(`TSUZURI_TOKEN_COMMAND ended with exit code ${code}`);
  // Never the output itself: it may be most of a token.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("TSUZURI_TOKEN_COMMAND did not print one token");
  }
  return { authorization: `Bearer ${token}` };
}
