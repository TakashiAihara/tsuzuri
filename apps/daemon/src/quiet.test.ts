import { expect, test } from "bun:test";

import { afterQuiet } from "./quiet.ts";

test("only what comes after a quiet time waits, and what comes right behind it", async () => {
  const handle = afterQuiet((name: string) => `${name} done`, { quietMs: 40, settleMs: 30 });
  const timed = async (name: string) => {
    const started = performance.now();
    expect(await handle(name)).toBe(`${name} done`);
    return performance.now() - started;
  };

  expect(await timed("busy")).toBeLessThan(20);
  await Bun.sleep(60);
  const [first, second] = await Promise.all([timed("first"), timed("second")]);
  expect(first).toBeGreaterThanOrEqual(25);
  expect(second).toBeGreaterThanOrEqual(25);
  expect(await timed("busy again")).toBeLessThan(20);
});
