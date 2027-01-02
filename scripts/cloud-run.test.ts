import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The script against a gcloud that only writes down what it was asked, and that
 * answers as a project does in which `exists` is there already.
 */
const GCLOUD = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$DIR/calls"
for arg in "$@"; do
  case "$arg" in
    --env-vars-file=*) cat "\${arg#*=}" > "$DIR/settings" ;;
    --data-file=-) cat > "$DIR/key-$(ls "$DIR" | grep -c '^key-')" ;;
  esac
done
case "$*" in
  "config get-value account") echo me@example.com ;;
  "projects describe"*) echo 42 ;;
  "projects get-ancestors"*) printf 'project\\n%s' "$ORGANIZATION" ;;
  "iap settings set"*) cat "$4" > "$DIR/iap" ;;
  "secrets versions list"*) echo 2; echo 1 ;;
  *--format=value\\(status.url\\)*) echo https://tsuzuri.example.com ;;
  *" describe "*) [ -n "$EXISTS" ] ;;
  "run jobs execute"*) [ -z "$ROUND_FAILS" ] ;;
esac
`;

const SETTINGS = `
# a comment
TSUZURI_STORAGE=s3://news
AWS_ENDPOINT_URL_S3=https://account.example.com
EMBEDDING_PROVIDER=openai-compatible
FETCH_SECRET_SHOP_ORIGIN=https://api.example.com
`;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsuzuri-cloud-run-"));
  await mkdir(join(dir, "bin"));
  await writeFile(join(dir, "bin/gcloud"), GCLOUD);
  await chmod(join(dir, "bin/gcloud"), 0o755);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function run(
  input: string,
  {
    settings = SETTINGS,
    env = {},
    args = [],
  }: { settings?: string; env?: Record<string, string>; args?: string[] } = {},
) {
  await writeFile(join(dir, "cloud-run.env"), settings);
  const child = Bun.spawn(
    [join(import.meta.dir, "cloud-run.sh"), "--project", "p", ...args, join(dir, "cloud-run.env")],
    {
      env: {
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        DIR: dir,
        EXISTS: "",
        ORGANIZATION: "",
        RETRY_SECONDS: "0",
        ...env,
      },
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const output =
    (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
  const read = (name: string) => readFile(join(dir, name), "utf8").catch(() => "");
  return { code: await child.exited, output, calls: await read("calls"), read };
}

const KEYS = ["postgres://db-key", "r2-id", "r2-key", "model-key", "shop-key"];

test("sets up an empty project without showing a key to anyone", async () => {
  const result = await run([...KEYS, "y", "client-id", "client-key", ""].join("\n"));

  expect(result.output).toContain("https://tsuzuri.example.com/ui/");
  expect(result.code).toBe(0);
  expect(await Promise.all(KEYS.map((_, i) => result.read(`key-${i}`)))).toEqual(KEYS);
  expect(await result.read("iap")).toContain('clientSecret: "client-key"');
  for (const key of [...KEYS, "client-key"]) {
    expect(result.output).not.toContain(key);
    expect(result.calls).not.toContain(key);
  }
  expect(result.calls).toContain(
    "--set-secrets=DATABASE_URL=tsuzuri-DATABASE_URL:latest," +
      "AWS_ACCESS_KEY_ID=tsuzuri-AWS_ACCESS_KEY_ID:latest," +
      "AWS_SECRET_ACCESS_KEY=tsuzuri-AWS_SECRET_ACCESS_KEY:latest," +
      "EMBEDDING_API_KEY=tsuzuri-EMBEDDING_API_KEY:latest," +
      "FETCH_SECRET_SHOP=tsuzuri-FETCH_SECRET_SHOP:latest",
  );
  expect(await result.read("settings")).toBe(
    `${SETTINGS.split("\n").slice(2).join("\n")}AWS_REGION=auto\nLOOPS_ENABLED=false\n`,
  );
  // Nobody is let in before the sign-in is there.
  expect(result.calls).not.toContain(" --allow-unauthenticated");
  expect(result.calls).toMatch(/run deploy tsuzuri .*--no-allow-unauthenticated --iap/);
});

test("starts nothing while another installation may be fetching", async () => {
  const result = await run([...KEYS, "", ""].join("\n"));
  expect(result.code).toBe(1);
  expect(result.calls).not.toContain("jobs execute");
  expect(result.calls).not.toContain("run deploy tsuzuri ");
  expect(result.calls).not.toContain("scheduler jobs create");
});

test("a first round that fails is for the person to judge", async () => {
  const env = { ROUND_FAILS: "1", ORGANIZATION: "organization" };
  const stopped = await run([...KEYS, "y", "n", ""].join("\n"), { env });
  expect(stopped.code).toBe(1);
  expect(stopped.calls).not.toContain("run deploy tsuzuri ");

  const wentOn = await run([...KEYS, "y", "y", ""].join("\n"), { env });
  expect(wentOn.code).toBe(0);
  expect(wentOn.calls).toContain("run deploy tsuzuri ");
});

test("an update asks for nothing and leaves the schedule alone", async () => {
  const result = await run("", { env: { EXISTS: "1", ORGANIZATION: "organization" } });
  expect(result.output).toContain("Done.");
  expect(result.code).toBe(0);
  expect(result.calls).toContain("builds submit");
  expect(result.calls).not.toMatch(/ create|versions|jobs execute|iap settings/);
});

test("a replaced key takes the old ones away", async () => {
  const result = await run("new-key\n", {
    args: ["--replace-secret", "AWS_SECRET_ACCESS_KEY"],
    env: { EXISTS: "1", ORGANIZATION: "organization" },
  });
  expect(result.code).toBe(0);
  expect(await result.read("key-0")).toBe("new-key");
  expect(result.calls).toContain(
    "secrets versions destroy 1 --secret=tsuzuri-AWS_SECRET_ACCESS_KEY",
  );
  expect(result.calls).not.toContain("destroy 2");
});

test.each([
  ["a key", `${SETTINGS}DATABASE_URL=postgres://x\n`, "take DATABASE_URL out"],
  ["a setting that is fixed here", `${SETTINGS}LOOPS_ENABLED=true\n`, "take LOOPS_ENABLED out"],
  ["no storage", "AWS_ENDPOINT_URL_S3=https://x\n", "TSUZURI_STORAGE"],
])("refuses a file with %s before it touches the project", async (_, settings, message) => {
  const result = await run("", { settings });
  expect(result.code).toBe(1);
  expect(result.output).toContain(message);
  expect(result.calls).toBe("");
});
