import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Authorize, authorizeWith } from "./authorization.ts";

const withCommand = (...args: Parameters<typeof authorizeWith>) =>
  authorizeWith(...args) as Authorize;

describe("authorizeWith", () => {
  test("there is nothing to send without a command", () => {
    expect(authorizeWith(undefined)).toBeUndefined();
    expect(authorizeWith("")).toBeUndefined();
  });

  test("a command that goes on printing is ended", async () => {
    await expect(withCommand("yes")()).rejects.toThrow("printed too much");
  });

  test("sends what the command prints", async () => {
    expect(await withCommand("echo abc.def")()).toEqual({ authorization: "Bearer abc.def" });
  });

  test("runs the command again once the token is old, and only then", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tsuzuri-token-"));
    try {
      const log = join(dir, "runs");
      let clock = 0;
      const authorize = withCommand(`echo x >> ${log}; echo token`, () => clock);
      await Promise.all([authorize(), authorize()]);
      clock = 9 * 60_000;
      await authorize();
      expect(await readFile(log, "utf8")).toBe("x\n");
      clock = 10 * 60_000;
      await authorize();
      expect(await readFile(log, "utf8")).toBe("x\nx\n");
      // Refused before that, for two requests at once and a late third one.
      const refused = await authorize();
      await Promise.all([authorize({ refused }), authorize({ refused })]);
      await authorize({ refused });
      expect(await readFile(log, "utf8")).toBe("x\nx\nx\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("gives up on a command that does not end, also when something it started goes on", async () => {
    for (const command of ["sleep 3", "sleep 3 | cat", "echo token; sleep 3"]) {
      const started = performance.now();
      await expect(withCommand(command, Date.now, 200)()).rejects.toThrow("took too long");
      expect(performance.now() - started).toBeLessThan(1500);
    }
  });

  test("leaves nothing running that it gave up on", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tsuzuri-token-"));
    try {
      const log = join(dir, "still-here");
      const command = `(sleep 0.6; echo x > ${log}) | cat`;
      await expect(withCommand(command, Date.now, 200)()).rejects.toThrow("took too long");
      const failed = `(sleep 0.6; echo x > ${log}) > /dev/null & exit 1`;
      await expect(withCommand(failed)()).rejects.toThrow("exit code 1");
      const wrong = `(sleep 0.6; echo x > ${log}) > /dev/null & echo two words`;
      await expect(withCommand(wrong)()).rejects.toThrow("did not print one token");
      await Bun.sleep(800);
      expect(await Bun.file(log).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("says what went wrong, without what was printed", async () => {
    await expect(withCommand("echo secret; exit 3")()).rejects.toThrow(/exit code 3/);
    await expect(withCommand("printf 'abc\\303'")()).rejects.toThrow("did not print one token");
    const error = await withCommand("echo two words")().catch((e: Error) => e);
    expect(String(error)).toContain("did not print one token");
    expect(String(error)).not.toContain("words");
  });
});
