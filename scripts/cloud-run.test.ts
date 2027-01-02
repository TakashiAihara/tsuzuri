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
  "iap settings get"*) echo "$SIGN_IN" ;;
  "run services list"*) [ -z "$EXISTS" ] || printf 'other\tus-east1\ntsuzuri\t%s\n' "$EXISTS" ;;
  "run jobs list"*) [ -z "$JOB" ] || printf 'tsuzuri-round\t%s\n' "$JOB" ;;
  "run deploy"*) [ -z "$SERVICE_FAILS" ] ;;
  "run jobs executions list"*) [ -z "$LIST_FAILS" ] || exit 1; [ -e "$DIR/asked" ] || echo "$RUNNING"; touch "$DIR/asked" ;;
  "builds submit ."*) pwd > "$DIR/built" ;;
  "auth print-access-token") echo access-token ;;
  "secrets versions list"*state=ENABLED*) [ -z "$EXISTS" ] || echo 2 ;;
  "secrets versions list"*) echo 2; echo 1 ;;
  *--format=value\\(status.url\\)*) echo https://tsuzuri.example.com ;;
  *" describe "*) [ -n "$EXISTS" ] ;;
  "run jobs execute"*) [ -z "$ROUND_FAILS" ] ;;
esac
`;

/** Stands in for the one request that gcloud has no command for. */
const CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$DIR/calls"
cat > "$DIR/header"
`;

// As people write such files.
const SETTINGS = [
  "# a comment",
  "TSUZURI_STORAGE=s3://news",
  "export AWS_ENDPOINT_URL_S3 = 'https://account.example.com'  ",
  '  EMBEDDING_PROVIDER="openai-compatible" # on Workers AI\r',
  "EMBEDDING_BASE_URL=https://ai.example.com/v1",
  "EMBEDDING_MODEL=@cf/baai/bge-m3",
  "CHAT_PROVIDER=none # later",
  "CHAT_MODEL=",
  'USER_AGENT=me "the reader" \\o/',
  "FETCH_SECRET_SHOP_ORIGIN=https://api.example.com/#x",
  "",
].join("\n");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tsuzuri-cloud-run-"));
  await mkdir(join(dir, "bin"));
  for (const [name, text] of Object.entries({ gcloud: GCLOUD, curl: CURL })) {
    await writeFile(join(dir, "bin", name), text);
    await chmod(join(dir, "bin", name), 0o755);
  }
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function run(
  input: string,
  {
    settings = SETTINGS,
    env = {},
    args = [],
    file = join(dir, "cloud-run.env"),
  }: { settings?: string; env?: Record<string, string>; args?: string[]; file?: string } = {},
) {
  await writeFile(join(dir, "cloud-run.env"), settings);
  const child = Bun.spawn(
    [join(import.meta.dir, "cloud-run.sh"), "--project", "p", ...args, file],
    {
      cwd: dir,
      env: {
        PATH: `${join(dir, "bin")}:${process.env.PATH}`,
        DIR: dir,
        EXISTS: "",
        ORGANIZATION: "",
        ROUND_FAILS: "",
        SERVICE_FAILS: "",
        LIST_FAILS: "",
        JOB: "",
        RUNNING: "",
        SIGN_IN: "",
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
  const result = await run(
    [...KEYS, "y", "1.apps.googleusercontent.com", "client-key", ""].join("\n"),
  );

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
  expect(Bun.YAML.parse(await result.read("settings"))).toEqual({
    TSUZURI_STORAGE: "s3://news",
    AWS_ENDPOINT_URL_S3: "https://account.example.com",
    EMBEDDING_PROVIDER: "openai-compatible",
    EMBEDDING_BASE_URL: "https://ai.example.com/v1",
    EMBEDDING_MODEL: "@cf/baai/bge-m3",
    CHAT_PROVIDER: "none",
    USER_AGENT: 'me "the reader" \\o/',
    FETCH_SECRET_SHOP_ORIGIN: "https://api.example.com/#x",
    AWS_REGION: "auto",
    LOOPS_ENABLED: "false",
  });
  expect(await result.read("header")).toBe("Authorization: Bearer access-token\n");
  expect(result.calls).not.toContain("Bearer");
  // Nobody is let in before the sign-in is there.
  expect(result.calls).not.toContain(" --allow-unauthenticated");
  expect(result.calls).toMatch(/run deploy tsuzuri .*--no-allow-unauthenticated --iap/);
});

test("finds the settings where it was started, and builds its own checkout", async () => {
  const env = { EXISTS: "us-west1", ORGANIZATION: "organization" };
  const result = await run("", { env, file: "./cloud-run.env" });
  expect(result.code).toBe(0);
  expect(await result.read("built")).toBe(`${join(import.meta.dir, "..")}\n`);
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
  const result = await run("", { env: { EXISTS: "us-west1", ORGANIZATION: "organization" } });
  expect(result.output).toContain("Done.");
  expect(result.code).toBe(0);
  expect(result.calls).toContain("builds submit");
  expect(result.calls).not.toMatch(/ create|versions add|destroy|jobs execute|iap settings set/);
});

test("an update stays in the region that was chosen", async () => {
  const env = { EXISTS: "europe-west4", ORGANIZATION: "organization" };
  const result = await run("", { env });
  expect(result.code).toBe(0);
  expect(result.calls).toContain("run deploy tsuzuri --region=europe-west4");
  expect(result.calls).not.toContain("us-west1");

  const moved = await run("", { env, args: ["--region", "us-west1"] });
  expect(moved.code).toBe(1);
  expect(moved.output).toContain("in europe-west4 already");
});

test("a setup that stopped before the service goes on in the same region", async () => {
  const env = { JOB: "europe-west4", ORGANIZATION: "organization" };
  const result = await run([...KEYS, "y", ""].join("\n"), { env });
  expect(result.code).toBe(0);
  expect(result.calls).not.toContain("us-west1");
});

test("the rounds stay as they were when the service does not start", async () => {
  const env = { EXISTS: "us-west1", SERVICE_FAILS: "1", ORGANIZATION: "organization" };
  const result = await run("", { env });
  expect(result.code).not.toBe(0);
  expect(result.calls).not.toContain("run jobs deploy");
});

test("does not take a question that failed for a no", async () => {
  const env = { LIST_FAILS: "1", ORGANIZATION: "organization" };
  const result = await run([...KEYS, "y", ""].join("\n"), { env });
  expect(result.code).toBe(1);
  expect(result.calls).not.toContain("jobs execute ");
});

test("waits for a first round that is still running", async () => {
  const env = { RUNNING: "1", ORGANIZATION: "organization" };
  const result = await run([...KEYS, "y", ""].join("\n"), { env });
  expect(result.code).toBe(0);
  expect(result.output).toContain("A round is running");
  expect(result.calls.match(/executions list/g)).toHaveLength(2);
  expect(result.calls.match(/jobs execute /g)).toHaveLength(1);
});

test("a sign-in page with a wrong key can be given another one", async () => {
  const env = { EXISTS: "us-west1", SIGN_IN: "1.apps.googleusercontent.com" };
  expect((await run("", { env })).calls).not.toContain("iap settings set");

  const mistyped = await run("client-key\n\n", { env, args: ["--new-sign-in"] });
  expect(mistyped.code).toBe(1);
  const result = await run("2.apps.googleusercontent.com\n new-key \n", {
    env,
    args: ["--new-sign-in"],
  });
  expect(result.code).toBe(0);
  expect(await result.read("iap")).toContain('clientSecret: "new-key"');
});

test.each([
  ["pooled", "postgres://u:hidden@ep-1-pooler.us-west-2.aws.neon.tech/db"],
  ["inside a command", "psql 'postgres://u:hidden@ep-1.us-west-2.aws.neon.tech/db'"],
])("does not store a connection string that is %s", async (_, url) => {
  const result = await run(`${url}\n`);
  expect(result.code).toBe(1);
  expect(result.calls).not.toContain("versions add");
  expect(result.output).not.toContain("hidden");
});

test("keys that belong together are replaced together, and the old ones destroyed", async () => {
  const result = await run("new-id\n new-key \n", {
    args: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"].flatMap((n) => ["--replace-secret", n]),
    env: { EXISTS: "us-west1", ORGANIZATION: "organization" },
  });
  expect(result.code).toBe(0);
  expect(await result.read("key-0")).toBe("new-id");
  expect(await result.read("key-1")).toBe("new-key");
  expect(result.calls).toContain(
    "secrets versions destroy 1 --secret=tsuzuri-AWS_SECRET_ACCESS_KEY",
  );
  expect(result.calls).not.toContain("destroy 2");
});

test.each([
  ["a key", `${SETTINGS}DATABASE_URL = hidden\n`, "take DATABASE_URL out"],
  ["a key nothing uses yet", `${SETTINGS}CHAT_API_KEY=hidden\n`, "take CHAT_API_KEY out"],
  ["a key for no site", `${SETTINGS}FETCH_SECRET_X=hidden\n`, "take FETCH_SECRET_X out"],
  ["a setting that is fixed here", `${SETTINGS}LOOPS_ENABLED=true\n`, "take LOOPS_ENABLED out"],
  ["a line that says nothing", `${SETTINGS}hidden\n`, "line 11 of"],
  ["the same setting twice", `${SETTINGS}TSUZURI_STORAGE=s3://b\n`, "twice"],
  ["a name for a key that the daemon refuses", "FETCH_SECRET_shop_ORIGIN=https://x\n", "capitals"],
  [
    "a provider without a model",
    `${SETTINGS}CHAT_MODEL=x\n`.replace("=none", "=openai-compatible").replace("CHAT_MODEL=\n", ""),
    "CHAT_BASE_URL",
  ],
  ["an octal number", `${SETTINGS}ROUND_MAX_SECONDS=0300\n`, "ROUND_MAX_SECONDS"],
  ["a path in the bucket", "TSUZURI_STORAGE=s3://news/feeds\n", "nothing behind it"],
  ["a directory for storage", "TSUZURI_STORAGE=file://./data\n", "TSUZURI_STORAGE=s3://"],
])("refuses a file with %s before it touches the project", async (_, settings, message) => {
  const result = await run("", { settings });
  expect(result.code).toBe(1);
  expect(result.output).toContain(message);
  expect(result.output).not.toContain("hidden");
  expect(result.calls).toBe("");
});
