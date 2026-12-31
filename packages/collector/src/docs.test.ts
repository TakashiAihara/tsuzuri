import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { checkSourceConfig } from "./registry.ts";

/** People start from the examples, so they have to work. */
test("every rule in docs/rules.md is one", async () => {
  const text = await readFile(new URL("../../../docs/rules.md", import.meta.url), "utf8");
  const examples = [...text.matchAll(/```yaml\n(.*?)```/gs)].map(
    (match) => Bun.YAML.parse(match[1] as string) as Record<string, unknown>,
  );
  const whole = examples.filter((example) => "url" in example);
  expect(whole.length).toBeGreaterThanOrEqual(3);
  for (const { url: _url, title: _title, labels: _labels, ...rule } of whole) {
    expect(checkSourceConfig("rows" in rule ? "rule" : "feed", rule)).toBeObject();
  }
  for (const rule of examples.filter((example) => !("url" in example))) {
    expect(checkSourceConfig("feed", rule)).toBeObject();
  }
});
