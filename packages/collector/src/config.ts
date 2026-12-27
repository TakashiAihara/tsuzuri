import { z } from "zod";

/**
 * The settings fetching depends on, read from the environment.
 *
 * Shared by the daemon, which has more of its own, and by `tsuzuri collect`,
 * which has none, so that a collector behaves the same wherever it runs.
 */
export const collectorConfigSchema = z.object({
  /** Identifies the crawler to site owners, with a way to reach the project. */
  USER_AGENT: z.string().default("tsuzuri/0.1 (+https://github.com/TakashiAihara/tsuzuri)"),

  /** Per-request timeout for fetching a feed. */
  FETCH_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),

  /**
   * Minimum gap between requests to the same host. Politeness, not tuning:
   * a couple of hundred subscriptions can otherwise hammer one publisher that
   * hosts many of them.
   */
  HOST_MIN_INTERVAL_MS: z.coerce.number().int().nonnegative().default(1_000),

  /** How many feeds to fetch at once. */
  FETCH_CONCURRENCY: z.coerce.number().int().positive().default(20),

  /** Consecutive failures before a source is marked degraded. */
  DEGRADE_AFTER_FAILURES: z.coerce.number().int().positive().default(5),

  /**
   * Allow subscriptions that resolve to loopback or private addresses.
   *
   * Off by default: a subscription URL tells this process where to send a
   * request, and the MCP server puts that within reach of an agent reading
   * untrusted articles. On for people who genuinely subscribe to something on
   * their own network, which is a real self-hosting case.
   */
  FETCH_ALLOW_PRIVATE_TARGETS: z.stringbool().default(false),
});

export type CollectorConfig = z.infer<typeof collectorConfigSchema>;
