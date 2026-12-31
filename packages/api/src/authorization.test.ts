import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { authorizeWith } from "./authorization.ts";

describe("authorizeWith", () => {
  test("sends nothing without a command", async () => {
    expect(await authorizeWith(undefined)()).toEqual({});
    expect(await authorizeWith("")()).toEqual({});
  });

  test("sends what the command prints", async () => {
    expect(await authorizeWith("echo abc.def")()).toEqual({ authorization: "Bearer abc.def" });
  });

  test("runs the command again once the token is old, and only then", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tsuzuri-token-"));
    try {
      const log = join(dir, "runs");
      let clock = 0;
      const authorize = authorizeWith(`echo x >> ${log}; echo token`, () => clock);
      await Promise.all([authorize(), authorize()]);
      clock = 9 * 60_000;
      await authorize();
      expect(await readFile(log, "utf8")).toBe("x\n");
      clock = 10 * 60_000;
      await authorize();
      expect(await readFile(log, "utf8")).toBe("x\nx\n");
      // Refused before that: whoever asks for a fresh one gets it.
      await authorize({ fresh: true });
      expect(await readFile(log, "utf8")).toBe("x\nx\nx\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("says what went wrong, without what was printed", async () => {
    await expect(authorizeWith("echo secret; exit 3")()).rejects.toThrow(/exit code 3/);
    const error = await authorizeWith("echo two words")().catch((e: Error) => e);
    expect(String(error)).toContain("did not print one token");
    expect(String(error)).not.toContain("words");
  });
});
