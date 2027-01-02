import { beforeEach, describe, expect, test } from "bun:test";

import { toast } from "./toast.ts";
import { undo, undoable } from "./undo.ts";

/** A change whose answer the test gives, and what was taken back so far. */
let taken: string[] = [];

function change(name: string) {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const step = undoable(async () => {
    if (await promise) taken.push(name);
  });
  const settled = promise.then((happened) => (happened ? step.done(name) : step.nothing()));
  return (happened: boolean) => {
    resolve(happened);
    return settled;
  };
}

describe("undo", () => {
  beforeEach(async () => {
    // At most one step is left from the test before.
    await undo();
    taken = [];
  });

  test("takes back the last change, once", async () => {
    await change("a")(true);
    await change("b")(true);
    await undo();
    await undo();
    expect(taken).toEqual(["b"]);
  });

  test("leaves the change before when nothing came of the last", async () => {
    await change("a")(true);
    await change("b")(false);
    await undo();
    expect(taken).toEqual(["a"]);
  });

  test("leaves the change before when undo was asked for before nothing came of it", async () => {
    await change("a")(true);
    const answer = change("b");
    const undone = undo();
    await answer(false);
    await undone;
    expect(taken).toEqual([]);
    await undo();
    expect(taken).toEqual(["a"]);
  });

  test("goes past several of which nothing came, whichever was answered first", async () => {
    await change("a")(true);
    const b = change("b");
    const c = change("c");
    await b(false);
    await c(false);
    await undo();
    expect(taken).toEqual(["a"]);
  });

  test("a change that is done says so also when another came after it", async () => {
    const a = change("a");
    const b = change("b");
    await a(true);
    expect(toast.get()).toMatchObject({ text: "a" });
    expect(toast.get()?.action).toBeUndefined();
    await b(true);
    expect(toast.get()?.action).toBeDefined();
    await undo();
    expect(taken).toEqual(["b"]);
  });
});
