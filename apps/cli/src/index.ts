#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import type {
  AddSourceRequest,
  EmbeddingStatus,
  EnrichRunResponse,
  ImportOpmlResponse,
  IngestRunResponse,
  ItemResponse,
  ItemSummary,
  ItemsFound,
  ItemsResponse,
  ItemsTarget,
  PreviewItem,
  PreviewRequest,
  PreviewResponse,
  RankedItem,
  RebuildResponse,
  ScoringState,
  SearchResponse,
  Source,
  SourcePatch,
  SuggestedTagsResponse,
  SuggestionAnswered,
  Tag,
  TagCreated,
  TagItemsRequest,
  TagOperation,
  TagsResponse,
  TranslateResponse,
} from "@tsuzuri/api";
import { type Authorization, authorizeWith } from "@tsuzuri/api/authorization";
import { snippetToText, tagKey } from "@tsuzuri/core";
import { Command } from "commander";

import { kindOf, type RuleFile, readRuleFile, writeRuleFile } from "./rule-file.ts";

/**
 * The CLI is a thin client of the daemon's HTTP API.
 *
 * It deliberately holds no database connection: the daemon is the only writer,
 * and keeping the CLI over HTTP means it works the same whether the daemon runs
 * on this machine or elsewhere. `collect` is the exception, and holds none
 * either: it is the collector, run on its own against storage.
 *
 * Convention throughout: data goes to stdout (machine readable with --json),
 * everything else goes to stderr, so output can be piped without filtering.
 */

type RankedItemsResponse = { items: RankedItem[]; scoring: ScoringState };

const DEFAULT_ENDPOINT = process.env.TSUZURI_ENDPOINT ?? "http://127.0.0.1:8787";

const authorize = authorizeWith(process.env.TSUZURI_TOKEN_COMMAND);

type GlobalOptions = { endpoint: string; json?: boolean };

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

function out(value: string): void {
  process.stdout.write(`${value}\n`);
}

async function call<T>(
  options: GlobalOptions,
  path: string,
  init?: RequestInit & { raw?: string },
): Promise<T> {
  const text = await callText(options, path, init);
  return (text ? JSON.parse(text) : {}) as T;
}

/** The body of a successful answer. Any other one is reported and ends the process. */
async function callText(
  options: GlobalOptions,
  path: string,
  init?: RequestInit & { raw?: string },
): Promise<string> {
  let { response, authorization } = await send(options, path, init);
  // The token may have run out. A refusal reached nobody, so asking again is
  // safe for a change as well.
  if (response.status === 401 && authorize) {
    // Unread, it would hold on to its connection.
    await response.body?.cancel();
    ({ response } = await send(options, path, init, authorization));
  }
  const text = await response.text();
  if (!response.ok) {
    log(`request failed (${response.status}): ${text}`);
    process.exit(1);
  }
  return text;
}

async function send(
  options: GlobalOptions,
  path: string,
  init: (RequestInit & { raw?: string }) | undefined,
  refused?: Authorization,
): Promise<{ response: Response; authorization: Authorization }> {
  let authorization: Authorization;
  try {
    authorization = (await authorize?.({ refused })) ?? {};
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  try {
    const response = await fetch(`${options.endpoint}${path}`, {
      ...init,
      headers: {
        ...(init?.body || init?.raw ? { "content-type": "application/json" } : {}),
        ...authorization,
        ...init?.headers,
      },
      body: init?.raw ?? init?.body,
    });
    return { response, authorization };
  } catch (error) {
    log(`cannot reach the daemon at ${options.endpoint}`);
    log(`  ${error instanceof Error ? error.message : String(error)}`);
    log("  start it with: bun run apps/daemon/src/index.ts");
    process.exit(2);
  }
}

function printJson(value: unknown): void {
  out(JSON.stringify(value, null, 2));
}

function formatAge(iso: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

const program = new Command();
program
  .name("tsuzuri")
  .description("AI-first feed reader: CLI client for the tsuzuri daemon")
  .option("--endpoint <url>", "daemon base URL", DEFAULT_ENDPOINT)
  .option("--json", "emit raw JSON on stdout");

const globals = (): GlobalOptions => program.opts<GlobalOptions>();

const feed = program.command("feed").description("manage subscriptions");

async function ruleFrom(path: string): Promise<RuleFile> {
  try {
    return await readRuleFile(path);
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}

/** Fetching what a site asks crawlers not to is a decision, and not to be made by copying a file. */
function warnAboutRobots(rule: Record<string, unknown>, url: string): void {
  const { robots } = (rule.fetch ?? {}) as { robots?: unknown };
  if (robots === "ignore") log(`note: this rule fetches ${url} whatever its robots.txt says`);
}

/** The part of a subscription that decides what is fetched and how it is read. */
async function whatToFetch(
  url: string | undefined,
  rulePath: string | undefined,
): Promise<{ request: PreviewRequest; file: RuleFile | null }> {
  const file = rulePath === undefined ? null : await ruleFrom(rulePath);
  const target = url ?? file?.url;
  if (target === undefined) {
    log(file ? `${rulePath} has no url; add one, or give it as an argument` : "give a URL");
    process.exit(2);
  }
  const rule = file && Object.keys(file.rule).length > 0 ? file.rule : null;
  if (rule) warnAboutRobots(rule, target);
  return {
    request: { url: target, ...(rule ? { kind: kindOf(rule), config: rule } : {}) },
    file,
  };
}

feed
  .command("add [url]")
  .description("subscribe to a feed, or to a page with a rule")
  .option("--rule <file>", "YAML file with a rule; its url, title and labels are the defaults")
  .option("--title <title>", "override the title")
  // One name per flag rather than a variadic option, which would take the URL
  // for a label when the flag comes first.
  .option(
    "--label <label>",
    "file it under this label; repeat for several",
    (label: string, labels: string[] | undefined) => [...(labels ?? []), label],
  )
  .action(
    async (url: string | undefined, opts: { rule?: string; title?: string; label?: string[] }) => {
      const { request, file } = await whatToFetch(url, opts.rule);
      const title = opts.title ?? file?.title;
      const labels = opts.label ?? file?.labels;
      const body: AddSourceRequest = {
        ...request,
        ...(title ? { title } : {}),
        ...(labels ? { labels } : {}),
      };
      const result = await call<{ source: Source }>(globals(), "/sources", {
        method: "POST",
        raw: JSON.stringify(body),
      });
      if (globals().json) return printJson(result);
      log(`subscribed: ${result.source.url}`);
      out(result.source.id);
    },
  );

feed
  .command("preview [url]")
  .description("fetch once and show the articles, without subscribing or storing anything")
  .option("--rule <file>", "YAML file with the rule to try")
  .action(async (url: string | undefined, opts: { rule?: string }) => {
    const { request } = await whatToFetch(url, opts.rule);
    const result = await call<PreviewResponse>(globals(), "/sources/preview", {
      method: "POST",
      raw: JSON.stringify(request),
    });
    if (globals().json) return printJson(result);
    for (const item of result.items) printPreview(item);
    log(`${result.items.length} articles`);
  });

function printPreview(item: PreviewItem): void {
  const date = item.publishedAtEstimated ? "no date" : item.publishedAt;
  out(`${date.padEnd(24)}  ${item.title ?? "(no title)"}`);
  const line = (name: string, value: string | null) => {
    if (value) out(`  ${name.padEnd(8)} ${value.replace(/\s+/g, " ").slice(0, 160)}`);
  };
  line("url", item.url);
  line("author", item.author);
  line("image", item.imageUrl);
  line("summary", item.summary);
  line("content", item.contentHtml);
}

feed
  .command("rule <id> [file]")
  .description("print a subscription's rule as YAML, or replace it with the one in a file")
  .option("--clear", "take the rule away")
  .action(async (id: string, path: string | undefined, opts: { clear?: boolean }) => {
    if (path !== undefined && opts.clear) {
      log("give a file or --clear, not both");
      process.exit(2);
    }
    const { sources } = await call<{ sources: Source[] }>(globals(), "/sources");
    const current = sources.find((source) => source.id === id.toLowerCase());
    if (!current) {
      log(`no subscription ${id}`);
      process.exit(1);
    }
    if (path === undefined && !opts.clear) {
      if (globals().json) return printJson(current.config);
      process.stdout.write(writeRuleFile(current));
      return;
    }
    const file = path === undefined ? null : await ruleFrom(path);
    // A file for another page would be taken without a word, and fail from the
    // next fetch on.
    if (file?.url !== undefined && file.url !== current.url) {
      log(`${path} is for ${file.url}, and the subscription is to ${current.url}`);
      process.exit(2);
    }
    if (file) warnAboutRobots(file.rule, current.url);
    const source = await patchSource(id, { config: file?.rule ?? {} });
    if (globals().json) return printJson({ source });
    log(`${source.title ?? source.url}: rule ${opts.clear ? "taken away" : "replaced"}`);
    log("articles already stored keep what they have; it is used from the next fetch on");
  });

feed
  .command("list")
  .description("list subscriptions")
  .action(async () => {
    const { sources } = await call<{ sources: Source[] }>(globals(), "/sources");
    if (globals().json) return printJson(sources);
    if (sources.length === 0) return log("no subscriptions yet");
    for (const source of sources) {
      const health =
        source.status === "active" && source.consecutiveFailures === 0
          ? "ok"
          : `${source.status}(${source.consecutiveFailures})`;
      const last = source.lastSuccessAt ? formatAge(source.lastSuccessAt) : "never";
      const labels = source.labels.map((label) => `  [${label}]`).join("");
      out(
        `${source.id}  ${health.padEnd(12)} ${last.padEnd(6)} ${source.title ?? source.url}${labels}`,
      );
    }
  });

feed
  .command("rm <id>")
  .description("unsubscribe")
  .action(async (id: string) => {
    await call(globals(), `/sources/${id}`, { method: "DELETE" });
    log(`removed ${id}`);
  });

async function patchSource(id: string, patch: SourcePatch): Promise<Source> {
  const { source } = await call<{ source: Source }>(
    globals(),
    `/sources/${encodeURIComponent(id)}`,
    { method: "PATCH", raw: JSON.stringify(patch) },
  );
  return source;
}

feed
  .command("disable <id>")
  .description("stop fetching a subscription, keeping it and its items")
  .action(async (id: string) => {
    const source = await patchSource(id, { disabled: true });
    if (globals().json) return printJson({ source });
    log(`disabled ${source.title ?? source.url}`);
  });

feed
  .command("enable <id>")
  .description("fetch a disabled subscription again")
  .action(async (id: string) => {
    const source = await patchSource(id, { disabled: false });
    if (globals().json) return printJson({ source });
    log(`enabled ${source.title ?? source.url}`);
  });

feed
  .command("label <id> <labels...>")
  .description("file a subscription under these labels as well")
  .option("--remove", "take these labels off instead")
  .action(async (id: string, labels: string[], opts: { remove?: boolean }) => {
    const source = await patchSource(id, {
      labels: opts.remove ? { remove: labels } : { add: labels },
    });
    if (globals().json) return printJson({ source });
    log(`${source.title ?? source.url}: ${source.labels.join(", ") || "no labels"}`);
  });

feed
  .command("import <file>")
  .description("import subscriptions from an OPML export; folders become labels")
  .action(async (file: string) => {
    const xml = await readFile(file, "utf8");
    const result = await call<ImportOpmlResponse>(globals(), "/sources/import-opml", {
      method: "POST",
      raw: xml,
      headers: { "content-type": "text/xml" },
    });
    if (globals().json) return printJson(result);
    log(
      `imported ${result.imported}, skipped ${result.skipped} already subscribed` +
        (result.relabelled > 0 ? ` (${result.relabelled} gained labels)` : ""),
    );
    for (const url of result.rejected) log(`  not usable, left out: ${url}`);
  });

feed
  .command("export")
  .description("write subscriptions to stdout as OPML; labels become folders")
  .action(async () => {
    process.stdout.write(await callText(globals(), "/sources/export-opml"));
  });

program
  .command("fetch")
  .description("poll subscriptions now")
  .option("--all", "ignore schedules and poll everything")
  .action(async (opts: { all?: boolean }) => {
    const result = await call<IngestRunResponse>(
      globals(),
      `/ingest/run${opts.all ? "?all=true" : ""}`,
      { method: "POST" },
    );
    if (globals().json) return printJson(result);
    log(`polled ${result.polled}, new items ${result.inserted}, failed ${result.failed}`);
    if (result.stoppedAt) {
      log(`loading stopped at ${result.stoppedAt.key}: ${result.stoppedAt.error}`);
    }
  });

/** How long an interrupted `collect` may take to write what it has. */
const STOP_DEADLINE_MS = 10_000;

program
  .command("collect")
  .description("fetch into storage without the daemon, e.g. from cron (see COLLECTOR_ENABLED)")
  .option("--due", "fetch the subscriptions that are due (the default)")
  .option("--all", "ignore schedules and fetch everything")
  .action(async (opts: { due?: boolean; all?: boolean }) => {
    if (opts.due && opts.all) {
      log("--due and --all ask for different things; pass one of them");
      process.exit(2);
    }
    // The one command that is not a client of the daemon, so the only one that
    // needs any of this.
    const { collectOnce, collectorConfigSchema, fetchSecretsFromEnv } = await import(
      "@tsuzuri/collector"
    );
    const { storageFromEnv } = await import("@tsuzuri/store");

    // The first signal ends the fetches in flight and writes what is done. A
    // second one, or a storage that does not answer, ends the process: a run
    // that hangs would hold up every one after it.
    const stop = new AbortController();
    let interruptedCode = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      process.on(signal, () => {
        if (stop.signal.aborted) process.exit(code);
        interruptedCode = code;
        stop.abort();
        deadline = setTimeout(() => {
          log("storage did not answer in time; what was fetched may not be written");
          process.exit(code);
        }, STOP_DEADLINE_MS);
      });
    }
    try {
      const config = collectorConfigSchema.safeParse(process.env);
      if (!config.success) {
        const issues = config.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
        throw new Error(`invalid configuration: ${issues.join("; ")}`);
      }
      const result = await collectOnce({
        // No default: a cron job that lost its environment would otherwise
        // write to a directory nobody reads.
        storage: storageFromEnv(process.env, { requireExplicit: true }),
        config: config.data,
        secrets: fetchSecretsFromEnv(process.env),
        all: Boolean(opts.all),
        signal: stop.signal,
      });
      clearTimeout(deadline);
      if (result.interrupted) process.exitCode = interruptedCode;
      if (globals().json) return printJson(result);
      if (result.interrupted) log("stopped early; what was not fetched stays due");
      const failed = result.results.filter((entry) => entry.status === "failed");
      const written = result.results.reduce((sum, entry) => sum + entry.written, 0);
      log(
        `fetched ${result.results.length} of ${result.subscriptions} subscriptions, ` +
          `${written} new items, ${failed.length} failed`,
      );
      for (const entry of failed) log(`  ${entry.id}: ${entry.error}`);
    } catch (error) {
      log(`collect failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

program
  .command("rebuild")
  .description("rebuild subscriptions, items, reads and stars in PostgreSQL from storage")
  .action(async () => {
    const result = await call<RebuildResponse>(globals(), "/rebuild", { method: "POST" });
    if (globals().json) return printJson(result);
    log(
      `${result.objects} objects, ${result.inserted} inserted, ` +
        `${result.linked} linked, ${result.rejected} rejected`,
    );
    if (result.stoppedAt) {
      log(`stopped at ${result.stoppedAt.key}: ${result.stoppedAt.error}`);
    }
  });

program
  .command("read")
  .description("list unread items, newest first")
  .option("--limit <n>", "how many", "20")
  .option("--source <id>", "restrict to one subscription")
  .option("--label <label>", "restrict to the subscriptions under a label")
  .option("--tag <name>", "list what carries a tag, read or not")
  .option("--starred", "list starred items, read or not")
  .option("--all", "include items already read")
  // No default: an omitted --by sends no `sort`, which leaves the choice to the
  // daemon's TIMELINE_DEFAULT_SORT. Defaulting to "recent" here would send it
  // explicitly and make that setting unreachable from the CLI.
  .option("--by <order>", "recent or score (default: the daemon's setting)")
  .option("--no-collapse", "show every report of a story, not one row per story")
  .action(
    async (opts: {
      limit: string;
      source?: string;
      label?: string;
      tag?: string;
      starred?: boolean;
      all?: boolean;
      by?: string;
      collapse: boolean;
    }) => {
      const params = new URLSearchParams({
        limit: opts.limit,
        unread: String(!opts.all && !opts.starred && !opts.tag),
      });
      if (opts.source) params.set("sourceId", opts.source);
      if (opts.label) params.set("label", opts.label);
      if (opts.tag) params.set("tag", (await tagNamed(opts.tag)).id);
      if (opts.starred) params.set("starred", "true");
      if (opts.by) params.set("sort", opts.by);
      if (!opts.collapse) params.set("collapse", "false");

      // Which shape came back is a property of the response, not of the flag,
      // precisely because the daemon may have chosen the ordering.
      const body = await call<{ items: ItemSummary[] } | RankedItemsResponse>(
        globals(),
        `/items?${params}`,
      );
      if (!("scoring" in body)) {
        // Same JSON shape either way. Which branch runs depends on the daemon's
        // TIMELINE_DEFAULT_SORT when --by is omitted, and a script parsing this
        // cannot see that setting -- so emitting an array here and an object
        // below would change the contract of `tsuzuri read --json` based on
        // server configuration. `scoring: null` is "no ranking was applied".
        if (globals().json) return printJson({ items: body.items, scoring: null });
        if (body.items.length === 0)
          return log(
            opts.tag ? "nothing tagged" : opts.starred ? "nothing starred" : "nothing unread",
          );
        for (const item of body.items) {
          out(
            `${item.id.slice(0, 8)}  ${formatAge(item.publishedAt).padEnd(5)} ${item.title ?? item.url}${otherReports(item, opts.collapse)}`,
          );
        }
        return;
      }

      const response = body;
      if (globals().json) return printJson(response);

      // Say when the list is not actually ranked. Dates and scores produce the
      // same-looking list, so silence here reads as "ranking thinks this is the
      // order", which is the one thing it does not mean.
      if (!response.scoring.active) {
        log(`not ranked: ${response.scoring.reason}`);
        if (response.scoring.signals < response.scoring.required) {
          log(`${response.scoring.signals} of ${response.scoring.required} signals so far`);
        }
      }
      if (response.items.length === 0) return log("nothing unread");

      for (const item of response.items) {
        // A leading dot marks a row the score did not choose. Without it, an
        // exploration slot is indistinguishable from a ranking bug.
        const mark = item.exploration ? "·" : " ";
        out(
          `${mark}${item.id.slice(0, 8)}  ${formatAge(item.publishedAt).padEnd(5)} ${item.title ?? item.url}${otherReports(item, opts.collapse)}`,
        );
      }
    },
  );

/**
 * " +7" when a collapsed row stands for seven other reports of the story.
 * Without it, collapsing is invisible: a row hiding duplicates looks exactly
 * like a story only one outlet ran.
 *
 * Only when collapsed. Under --no-collapse every report is already on screen,
 * and "+1" beside each would read as one more hidden behind it.
 */
function otherReports(item: { clusterSize: number }, collapsed: boolean): string {
  return collapsed && item.clusterSize > 1 ? `  +${item.clusterSize - 1}` : "";
}

program
  .command("search <query...>")
  .description("hybrid search over everything stored")
  .option("--limit <n>", "how many", "20")
  .option("--since <when>", "only items newer than this, e.g. 7d or an ISO date")
  .option("--source <id>", "restrict to one subscription")
  .option("--label <label>", "restrict to the subscriptions under a label")
  .option("--tag <name>", "restrict to what carries a tag")
  .option("--unread", "exclude items already read")
  .action(
    async (
      query: string[],
      opts: {
        limit: string;
        since?: string;
        source?: string;
        label?: string;
        tag?: string;
        unread?: boolean;
      },
    ) => {
      const params = new URLSearchParams({ q: query.join(" "), limit: opts.limit });
      if (opts.since) params.set("since", opts.since);
      if (opts.source) params.set("sourceId", opts.source);
      if (opts.label) params.set("label", opts.label);
      if (opts.tag) params.set("tag", (await tagNamed(opts.tag)).id);
      if (opts.unread) params.set("unreadOnly", "true");

      const response = await call<SearchResponse>(globals(), `/search?${params}`);
      if (globals().json) return printJson(response);

      // Say when half the search was switched off. An empty list otherwise
      // looks the same as a corpus that genuinely had no match.
      if (response.mode === "text-only" && response.reason) {
        log(`full-text only: ${response.reason}`);
      }
      if (response.results.length === 0) return log("no matches");

      for (const hit of response.results) {
        out(
          `${hit.id.slice(0, 8)}  ${formatAge(hit.publishedAt).padEnd(5)} ${hit.title ?? hit.url}`,
        );
        // The daemon escapes the text and then wraps matches in a
        // span, so tags and entities both have to go. Shared with the MCP
        // server, which renders the same snippets.
        const snippet = snippetToText(hit.snippet);
        if (snippet) out(`          ${snippet.slice(0, 160)}`);
      }
    },
  );

program
  .command("show <id>")
  .description("print one item")
  .action(async (id: string) => {
    const { item, enrichment, tags } = await call<ItemResponse>(
      globals(),
      `/items/${encodeURIComponent(id)}`,
    );
    if (globals().json) return printJson({ item, enrichment, tags });
    out(item.title ?? "(untitled)");
    out(item.url);
    if (item.author) out(`by ${item.author}`);
    // The model's summary in place of the feed's, and the feed's when there is
    // no model one: without the field the two are indistinguishable, and
    // `summarySource` says which this is (D35).
    const summary = enrichment.summary ?? item.summary;
    if (summary) out(`\n${summary}`);
    if (enrichment.translation) {
      out(`\n${enrichment.translation.title} (${enrichment.translation.lang})`);
      out(enrichment.translation.text);
    }
    // One a model put there and nobody has decided about is marked as its guess.
    const tagged = tags.map((tag) => (tag.by === "model" ? `${tag.name}?` : tag.name));
    if (tagged.length > 0) out(`\ntags: ${tagged.join(", ")}`);
    out(`\n${item.searchText || "(no body)"}`);
  });

program
  .command("mark <ids...>")
  .description("mark items read")
  .option("--unread", "mark unread instead")
  // Paired with `read --no-collapse`. `read` shows one row per story, so the
  // id you mark stands for the story, and every report of it is read with it;
  // otherwise the duplicates stay unread and reappear under --no-collapse.
  .option("--no-collapse", "mark only the report named, not the whole story")
  .action(async (ids: string[], opts: { unread?: boolean; collapse: boolean }) => {
    for (const id of ids) {
      await call(globals(), `/items/${id}/state`, {
        method: "POST",
        raw: JSON.stringify({
          read: !opts.unread,
          scope: opts.collapse ? "cluster" : "item",
        }),
      });
    }
    log(`${opts.unread ? "unmarked" : "marked"} ${ids.length}`);
  });

program
  .command("star <ids...>")
  .description("star items (a positive signal for future scoring)")
  .action(async (ids: string[]) => {
    for (const id of ids) {
      await call(globals(), `/items/${id}/state`, {
        method: "POST",
        raw: JSON.stringify({ starred: true }),
      });
    }
    log(`starred ${ids.length}`);
  });

program
  .command("reindex")
  .description("embed items that have no vector yet")
  .option(
    "--embedding-model <name>",
    "rebuild every vector into this model; must match the configured EMBEDDING_MODEL. Destroys all existing vectors",
  )
  .action(async (opts: { embeddingModel?: string }) => {
    // Without the flag this is a plain backfill, which the daemon is doing
    // anyway; the command exists so that "fill the gaps" and "throw everything
    // away and start again" are visibly different requests.
    if (!opts.embeddingModel) {
      const status = await call<EmbeddingStatus>(globals(), "/embeddings/status");
      if (globals().json) return printJson(status);
      if (status.state !== "ready") {
        log(`embeddings are ${status.state}${status.message ? `: ${status.message}` : ""}`);
        return;
      }
      log(
        `backfill runs continuously: ${status.counts.embedded}/${status.counts.total} embedded, ` +
          `${status.counts.pending} pending, ${status.counts.failed} failed`,
      );
      log("to rebuild every vector into a different model, pass --embedding-model <name>");
      return;
    }

    log(`rebuilding every vector into ${opts.embeddingModel}. Existing vectors are discarded.`);
    await call<EmbeddingStatus>(globals(), "/embeddings/reindex", {
      method: "POST",
      raw: JSON.stringify({ model: opts.embeddingModel }),
    });

    // Poll rather than hold a request open for the length of a full re-embed.
    for (;;) {
      const status = await call<EmbeddingStatus>(globals(), "/embeddings/status");
      if (!status.reindexing) {
        // The rebuild runs detached from the request that started it, so
        // "no longer running" is not the same as "finished". Decided before
        // the output format is chosen, or --json would report the failure in
        // its body and still exit 0, and a script would see success.
        if (status.lastReindexError) {
          if (globals().json) printJson(status);
          else log(`reindex failed: ${status.lastReindexError}`);
          process.exit(1);
        }
        if (globals().json) return printJson(status);
        log(
          `done: ${status.counts.embedded}/${status.counts.total} embedded, ` +
            `${status.counts.failed} failed`,
        );
        return;
      }
      log(`  ${status.counts.embedded}/${status.counts.total} embedded…`);
      await Bun.sleep(2000);
    }
  });

program
  .command("doctor")
  .description("report what is configured and what is not")
  .action(async () => {
    const report = await call<Record<string, unknown>>(globals(), "/doctor");
    printJson(report);
  });

/**
 * Re-running enrichment over history.
 *
 * `--since` is required rather than defaulted: a rerun spends model calls, and
 * the period to spend them on is the one thing the daemon cannot guess. It is
 * also what makes the command useful -- a new prompt version is evaluated
 * against articles already stored, without refetching anything.
 */
const enrich = program
  .command("enrich")
  .description("re-run enrichment over stored articles")
  // Checked rather than declared with requiredOption, which commander would
  // then also demand of `enrich prune`, which has no period to give.
  .option("--since <when>", "how far back to go, e.g. 7d or an ISO date")
  .option("--kind <kind>", "summary, tags or translation; all of them by default")
  .option("--force", "re-run articles already answered for this prompt, ignoring any retry backoff")
  .option(
    "--force-before <when>",
    "with --force: re-run only what was written before this instant, e.g. the cutoff the last run returned",
  )
  .action(
    async (opts: { since?: string; kind?: string; force?: boolean; forceBefore?: string }) => {
      if (!opts.since) {
        log(
          "enrich needs --since, e.g. --since 7d: it spends model calls, and no period is a guess",
        );
        process.exit(2);
      }
      if (opts.forceBefore && !opts.force) {
        log(
          "--force-before only means something with --force; without it nothing is re-run anyway",
        );
        process.exit(2);
      }
      const body = JSON.stringify({
        since: opts.since,
        ...(opts.kind ? { kind: opts.kind } : {}),
        force: Boolean(opts.force),
        // Absent rather than null on the first call, so the daemon measures
        // against the instant the request began.
        ...(opts.forceBefore ? { forceBefore: opts.forceBefore } : {}),
      });
      const result = await call<EnrichRunResponse>(globals(), "/enrich", {
        method: "POST",
        raw: body,
      });
      if (globals().json) return printJson(result);
      log(
        `enriched ${result.items} articles: ${result.summarised} summarised, ` +
          `${result.tagged} tagged, ${result.translated} translated, ${result.failed} failed`,
      );
      if (result.error) log(`stopped: ${result.error}`);
      // Said rather than inferred from a smaller-than-expected count: a run
      // stopped by the hourly limit looks exactly like one with nothing to do,
      // and repeating the command as typed would spend the hour again on the
      // articles it has already written.
      if (result.bounded && result.forceBefore) {
        log(
          `continue the rest with: tsuzuri enrich --since ${opts.since}${opts.kind ? ` --kind ${opts.kind}` : ""} --force --force-before ${result.forceBefore}`,
        );
      } else if (result.bounded) {
        log("stopped at ENRICH_MAX_ITEMS_PER_HOUR; run it again for the rest");
      }
    },
  );

enrich
  .command("prune")
  .description("delete enrichments that are not current")
  // Required, and sent nowhere: the daemon always keeps the current
  // combinations and there is no request that says otherwise. Typing it is
  // still worth a moment, because the flag names the one thing that makes this
  // command safe to run at all (D27).
  .requiredOption(
    "--keep-current",
    "keep the configured model at this build's prompt versions; everything else goes",
  )
  .action(async () => {
    const result = await call<{ pruned: number }>(globals(), "/enrich/prune", {
      method: "POST",
    });
    if (globals().json) return printJson(result);
    log(`pruned ${result.pruned} enrichments`);
  });

/** The tag of this name, however its letters are cased. Ends the process when there is none. */
async function tagNamed(name: string): Promise<Tag> {
  const { tags } = await call<TagsResponse>(globals(), "/tags");
  const tag = tags.find((one) => tagKey(one.name) === tagKey(name));
  if (tag) return tag;
  log(`no tag "${name}"`);
  process.exit(1);
}

/** Say what a change to tags did, and how to take it back. */
function reportOperation(result: TagOperation, done: string): void {
  if (globals().json) printJson(result);
  else if (result.op === null) log("nothing to change");
  else {
    log(done);
    log(`take it back with: tsuzuri tags undo ${result.op}`);
  }
}

const tags = program.command("tags").description("manage tags, and review the ones suggested");

tags
  .command("list")
  .description("list tags with how many articles carry each")
  .action(async () => {
    const response = await call<TagsResponse>(globals(), "/tags");
    if (globals().json) return printJson(response);
    if (response.tags.length === 0) return log("no tags; make one with: tsuzuri tag <name> <id>");
    for (const tag of response.tags) {
      const unread = tag.unread > 0 ? `  (${tag.unread} unread)` : "";
      out(`${String(tag.items).padStart(6)}  ${tag.name}${unread}`);
    }
  });

tags
  .command("create <name>")
  .description("make a tag that is on nothing yet")
  .option("--by-model", "let the model attach it to articles from now on")
  .action(async (name: string, opts: { byModel?: boolean }) => {
    const result = await call<TagCreated>(globals(), "/tags", {
      method: "POST",
      raw: JSON.stringify({ name, byModel: opts.byModel ?? false }),
    });
    reportOperation(result, `created ${name}`);
  });

tags
  .command("rename <tag> <name>")
  .description("rename a tag on everything that carries it")
  .action(async (tag: string, name: string) => {
    const result = await call<TagOperation>(globals(), `/tags/${(await tagNamed(tag)).id}`, {
      method: "PATCH",
      raw: JSON.stringify({ name }),
    });
    reportOperation(result, `renamed ${tag} to ${name}`);
  });

tags
  .command("merge <tag> <into>")
  .description("put another tag on everything that carries this one, and delete this one")
  .action(async (tag: string, into: string) => {
    const [from, to] = [await tagNamed(tag), await tagNamed(into)];
    const result = await call<TagOperation>(globals(), `/tags/${from.id}/merge`, {
      method: "POST",
      raw: JSON.stringify({ into: to.id }),
    });
    reportOperation(result, `merged ${from.name} into ${to.name}, ${result.changed} articles`);
  });

tags
  .command("delete <tag>")
  .description("take a tag off everything and delete it; the articles stay")
  .action(async (name: string) => {
    const tag = await tagNamed(name);
    const result = await call<TagOperation>(globals(), `/tags/${tag.id}`, { method: "DELETE" });
    reportOperation(result, `deleted ${tag.name}, which was on ${result.changed} articles`);
  });

tags
  .command("undo <operation>")
  .description("take back one change to tags, by what it printed")
  .action(async (op: string) => {
    const result = await call<TagOperation>(globals(), `/tag-ops/${encodeURIComponent(op)}/undo`, {
      method: "POST",
    });
    reportOperation(result, `took it back, ${result.changed} articles`);
  });

tags
  .command("review")
  .description("list suggested tags that have been seen often enough to decide on")
  .action(async () => {
    const { suggestions } = await call<SuggestedTagsResponse>(globals(), "/tags/suggestions");
    if (globals().json) return printJson(suggestions);
    if (suggestions.length === 0) return log("nothing waiting for a decision");
    for (const suggestion of suggestions) {
      out(`${String(suggestion.observations).padStart(4)}  ${suggestion.slug}`);
    }
    log("approve one with: tsuzuri tags approve <slug>");
  });

for (const [name, status] of [
  ["approve", "approved"],
  ["reject", "rejected"],
] as const) {
  tags
    .command(`${name} <slug>`)
    .description(
      status === "approved"
        ? "make a suggested tag a real one, attached to articles from now on"
        : "answer a suggested tag; it will not be offered again",
    )
    .action(async (slug: string) => {
      const result = await call<SuggestionAnswered>(
        globals(),
        `/tags/suggestions/${encodeURIComponent(slug)}/${name}`,
        { method: "POST" },
      );
      if (globals().json) return printJson(result);
      log(`${status} ${slug}`);
    });
}

type TargetOptions = {
  search?: string;
  all?: boolean;
  starred?: boolean;
  source?: string;
  label?: string;
  dryRun?: boolean;
};

for (const [name, change] of [
  ["tag", "add"],
  ["untag", "remove"],
] as const) {
  program
    .command(`${name} <tag> [ids...]`)
    .description(
      change === "add"
        ? "put a tag on items, or on everything in a list or a search; a new name makes the tag"
        : "take a tag off items, or off everything in a list or a search",
    )
    .option("--search <query>", "every item that holds all of these words, however old")
    .option("--all", "every item, or every one of --source or --label")
    .option("--starred", "every starred item, or those of --source or --label")
    .option("--source <id>", "restrict --search, --all or --starred to one subscription")
    .option("--label <label>", "restrict them to the subscriptions under a label")
    .option("--dry-run", "only say how many items it would be")
    .action(async (tag: string, ids: string[], opts: TargetOptions) => {
      const target = await targetOf(ids, opts);
      if (opts.dryRun) {
        const { count } = await call<ItemsFound>(globals(), "/items/find", {
          method: "POST",
          raw: JSON.stringify({ target }),
        });
        if (globals().json) return printJson({ count });
        return log(`${count} articles`);
      }
      // By id when taking off, so that a mistyped name is said to be one.
      const request: TagItemsRequest =
        change === "add"
          ? { target, add: [{ name: tag }] }
          : { target, remove: [{ id: (await tagNamed(tag)).id }] };
      const result = await call<TagOperation>(globals(), "/items/tags", {
        method: "POST",
        raw: JSON.stringify(request),
      });
      reportOperation(
        result,
        `${change === "add" ? `put ${tag} on` : `took ${tag} off`} ${result.changed} articles`,
      );
    });
}

/** Which articles a command means. Exactly one way of saying it. */
async function targetOf(ids: string[], opts: TargetOptions): Promise<ItemsTarget> {
  const ways = [ids.length > 0, opts.search !== undefined, opts.all, opts.starred];
  if (ways.filter(Boolean).length !== 1) {
    log("name items by id, or give one of --search, --all and --starred");
    process.exit(1);
  }
  if (ids.length > 0) {
    if (opts.source || opts.label) {
      log("--source and --label go with --search, --all and --starred, not with ids");
      process.exit(1);
    }
    const found: string[] = [];
    // A listing prints the start of an id, and a change wants the whole.
    for (const id of ids) {
      const { item } = await call<ItemResponse>(globals(), `/items/${encodeURIComponent(id)}`);
      found.push(item.id);
    }
    return { ids: found };
  }
  const scope = {
    ...(opts.source ? { sourceId: opts.source } : {}),
    ...(opts.label ? { label: opts.label } : {}),
  };
  // By the daemon's clock, which may be another machine's.
  const { asOf: until } = await call<ItemsResponse>(globals(), "/items?limit=1&sort=recent");
  if (opts.search !== undefined) return { search: { q: opts.search, ...scope }, until };
  // Every report and not one row per story: with nothing on screen, "every
  // item" is not the rows of a list.
  return { list: { show: opts.starred ? "starred" : "all", collapse: false, ...scope }, until };
}

program
  .command("translate <id>")
  .description("translate one article's body into ENRICH_TRANSLATE_TO")
  // Not automatic: a body is a large call on text nobody has decided to read,
  // so asking is the point (D30). Answered under a larger output bound than a
  // summary, and refused outright for a body too long to send whole.
  .action(async (id: string) => {
    const result = await call<TranslateResponse>(
      globals(),
      `/items/${encodeURIComponent(id)}/translate`,
      { method: "POST" },
    );
    if (globals().json) return printJson(result);
    out(result.text);
    // Silent on a cached answer would read as "the model was called again",
    // which is the difference between a free repeat and a paid one.
    if (result.cached) log(`(stored translation of ${result.lang}, no call made)`);
  });

await program.parseAsync(process.argv);
