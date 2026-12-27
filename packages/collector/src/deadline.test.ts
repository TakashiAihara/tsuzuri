import { describe, expect, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createDeadline } from "./deadline.ts";

describe("createDeadline", () => {
  test("aborts when the time is up", async () => {
    const { signal } = createDeadline(20);
    expect(signal.aborted).toBe(false);
    await sleep(60);
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error).name).toBe("TimeoutError");
  });

  test("does not count the time it is held, and starts again when nobody holds it", async () => {
    const deadline = createDeadline(60);
    deadline.hold();
    deadline.hold();
    await sleep(120);
    deadline.resume();
    await sleep(120);
    expect(deadline.signal.aborted).toBe(false);
    deadline.resume();
    await sleep(150);
    expect(deadline.signal.aborted).toBe(true);
  });

  test("holding does not give the time already used back", async () => {
    const deadline = createDeadline(300);
    await sleep(200);
    deadline.hold();
    deadline.resume();
    await sleep(200);
    expect(deadline.signal.aborted).toBe(true);
  });
});
