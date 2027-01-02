import { describe, expect, test } from "bun:test";

import {
  fillSecrets,
  namesCredential,
  secretReferences,
  secretsWellWritten,
  writesCredential,
} from "./secret.ts";

/** Written this way so that no template string is meant. */
const ref = (name: string) => `$\{${name}}`;

test("a text can name several secrets around its own words", () => {
  const text = `Bearer ${ref("A")}.${ref("B_2")}`;
  expect(secretReferences(text)).toEqual(["A", "B_2"]);
  expect(fillSecrets(text, (name) => name.toLowerCase())).toBe("Bearer a.b_2");
});

test("a long text of references that never close is gone through at once", () => {
  const startedAt = performance.now();
  expect(secretsWellWritten(("$" + "{{|").repeat(200_000))).toBe(false);
  expect(performance.now() - startedAt).toBeLessThan(1000);
});

test("a value with a dollar sign in it goes in as it is", () => {
  expect(fillSecrets(ref("A"), () => "$&$1")).toBe("$&$1");
});

test.each([
  ["no secret at all", true],
  ["costs $5 {or so}", true],
  [ref("GITHUB"), true],
  [ref("github"), false],
  [ref(""), false],
  [ref("SITE_ORIGIN"), false],
  ["$" + "{OPEN", false],
  ["$" + "{A$" + "{B}", false],
])("%s is well written: %p", (text, well) => {
  expect(secretsWellWritten(text)).toBe(well);
});

test.each([
  [`Bearer ${ref("A")}`, false],
  [`session=${ref("A")}; theme=dark; timezone=Asia/Tokyo`, false],
  [`ApiKey ${ref("ID")}:${ref("KEY")}`, false],
  ["Bearer abc", true],
  [`${ref("A")}ghp0123456789abcdefgh`, true],
])("%s has a credential written out: %p", (value, written) => {
  expect(writesCredential(value)).toBe(written);
});

describe("namesCredential", () => {
  test.each([
    "Authorization",
    "authorization",
    "Cookie",
    "X-Api-Key",
    "apikey",
    "api_key",
    "PRIVATE-TOKEN",
    "access_token",
    "client_secret",
    "accessToken",
    "clientSecret",
    "apiKey",
    "privateKey",
  ])("%s does", (name) => {
    expect(namesCredential(name)).toBe(true);
  });

  test.each(["Accept", "Accept-Language", "X-Requested-With", "keyword", "tokens", "monkey"])(
    "%s does not",
    (name) => {
      expect(namesCredential(name)).toBe(false);
    },
  );
});
