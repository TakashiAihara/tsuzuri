import { z } from "zod";

import { timeZoneOffsetMinutes } from "./date.ts";
import { namesCredential, secretsWellWritten, writesCredential } from "./secret.ts";

/**
 * How a subscription turns what it fetches into items, as a person writes it.
 *
 * Three stages, each replaceable on its own: fetch the content, split it into
 * rows, fill the fields of an item from a row. A rule is the `config` of a
 * subscription, so it is recorded with it and survives a rebuild.
 *
 * A feed needs no rule. It comes with rows and with fields, and a rule for one
 * only names the fields that should be filled differently.
 */

/** The fields of an item a rule can fill, by the names it uses for them. */
export const ITEM_FIELDS = [
  "url",
  "title",
  "author",
  "publishedAt",
  "image",
  "summary",
  "content",
] as const;
export type ItemField = (typeof ITEM_FIELDS)[number];

const selectorSchema = z.string().trim().min(1, "an empty selector");

const replacementSchema = z.strictObject({
  pattern: z
    .string()
    .min(1)
    .max(1000)
    .refine((pattern) => {
      try {
        new RegExp(pattern, "g");
        return true;
      } catch {
        return false;
      }
    }, "not a regular expression"),
  with: z.string().max(1000),
});

const fieldRuleShape = {
  /**
   * Where in the row the value is. Several are tried in order, and the first
   * that finds something counts. Left out for a feed, it is the value the feed
   * gives the field anyway.
   */
  from: z.union([selectorSchema, z.array(selectorSchema).min(1)]).optional(),
  /**
   * The value, written out around selectors in braces:
   * `https://example.com/works/{id}`. Nothing when one of them finds nothing.
   * `{{` and `}}` stand for the braces themselves.
   */
  template: z.string().min(1).optional(),
  /** Changes to the value, in this order. Every match is replaced. */
  replace: z.array(replacementSchema).min(1).max(50).optional(),
};

/** `title: ".//h2"` is short for `title: { from: ".//h2" }`. */
function orSelector<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    (value) => (typeof value === "string" || Array.isArray(value) ? { from: value } : value),
    schema,
  );
}

type Shape = { from?: unknown; template?: unknown; replace?: unknown; timezone?: unknown };
const saysSomething = (rule: Shape) => Object.values(rule).some((value) => value !== undefined);
const oneOrigin = (rule: Shape) => rule.from === undefined || rule.template === undefined;

const fieldRuleSchema = orSelector(
  z
    .strictObject(fieldRuleShape)
    .refine(saysSomething, "says nothing about the field")
    .refine(oneOrigin, "from and template are two ways to say the same; give one"),
);

const dateRuleSchema = orSelector(
  z
    .strictObject({
      ...fieldRuleShape,
      /** The IANA zone of dates that do not say which they are in. UTC otherwise. */
      timezone: z
        .string()
        .refine((name) => timeZoneOffsetMinutes(name) !== null, "not a time zone")
        .optional(),
    })
    .refine(saysSomething, "says nothing about the field")
    .refine(oneOrigin, "from and template are two ways to say the same; give one"),
);

const fieldRulesSchema = z.strictObject({
  url: fieldRuleSchema.optional(),
  title: fieldRuleSchema.optional(),
  author: fieldRuleSchema.optional(),
  publishedAt: dateRuleSchema.optional(),
  image: fieldRuleSchema.optional(),
  summary: fieldRuleSchema.optional(),
  content: fieldRuleSchema.optional(),
});
export type FieldRules = z.infer<typeof fieldRulesSchema>;
export type FieldRule = NonNullable<FieldRules["publishedAt"]>;

/** Headers the pipeline sets itself, or that would break the request. */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  "user-agent",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "if-none-match",
  "if-modified-since",
  // A piece of an answer cannot be read, nor one packed in a way nobody knows.
  "range",
  "if-range",
  "accept-encoding",
]);

const BADLY_WRITTEN_SECRET =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: how a rule writes it
  "a secret is written ${NAME}, in capitals, digits and underscores";

/** Names and values to send along, where a value can name secrets as `${NAME}`. */
function additionsSchema(where: "header" | "parameter") {
  return z.record(z.string().min(1), z.string()).superRefine((additions, context) => {
    for (const [name, value] of Object.entries(additions)) {
      const issue = (message: string) =>
        context.addIssue({ code: "custom", path: [name], message });
      if (where === "header") {
        if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) issue("not the name of a header");
        if (/[^\t\x20-\x7e]/.test(value)) issue("a header is plain ASCII on one line");
        if (RESERVED_HEADERS.has(name.toLowerCase())) issue("is not a rule's to set");
      }
      if (!secretsWellWritten(value)) {
        issue(BADLY_WRITTEN_SECRET);
      } else if (namesCredential(name) && writesCredential(value)) {
        // Rules are recorded in the storage and shown by the API.
        issue(
          // biome-ignore lint/suspicious/noTemplateCurlyInString: how a rule writes it
          "looks like a credential, and a rule is no place for one: name a secret as ${NAME} " +
            "and set FETCH_SECRET_NAME where the fetching is done (see docs/rules.md)",
        );
      }
    }
  });
}

/** How the content is had over HTTP, which is the only way for a feed. */
const httpShape = {
  type: z.literal("http").default("http"),
  headers: additionsSchema("header").optional(),
  /** Parameters added to the URL's own. */
  query: additionsSchema("parameter").optional(),
};

/** Most objects of a bucket one fetch reads, and how many it does unasked. */
const MAX_OBJECTS = 100;
const DEFAULT_OBJECTS = 10;

/**
 * Objects in a bucket of S3, or of whatever speaks its protocol. Which, the
 * subscription's URL says: `https://<endpoint>/<bucket>/<key>`.
 */
const s3Schema = z
  .strictObject({
    type: z.literal("s3"),
    /**
     * Written out: it is no secret, and is sent as it is. A secret named here
     * would be as well.
     */
    accessKeyId: z
      .string()
      .regex(/^[\w+/=.-]+$/, "not an access key id, which is written out")
      .optional(),
    secretAccessKey: z
      .string()
      .refine(
        (value) => /^\$\{[^{}]*\}$/.test(value) && secretsWellWritten(value),
        // biome-ignore lint/suspicious/noTemplateCurlyInString: how a rule writes it
        "a rule is no place for a key: name it as ${NAME} and set FETCH_SECRET_NAME where the " +
          "fetching is done (see docs/rules.md)",
      )
      .optional(),
    /** R2 knows only `auto`, and most others do not look at it. AWS does. */
    region: z
      .string()
      .regex(/^[\w-]+$/, "not a region")
      .default("auto"),
    /** Of the objects a `*` in the URL finds, how many of the last changed ones are read. */
    newest: z.int().min(1).max(MAX_OBJECTS).default(DEFAULT_OBJECTS),
  })
  .refine((rule) => (rule.accessKeyId === undefined) === (rule.secretAccessKey === undefined), {
    message: "accessKeyId and secretAccessKey go together; a public bucket needs neither",
  });
export type S3Fetch = z.infer<typeof s3Schema>;

/** HTTP is what is meant when nothing is said. */
const fetchSchema = z.preprocess(
  (value) =>
    typeof value === "object" && value !== null && !Array.isArray(value) && !("type" in value)
      ? { type: "http", ...value }
      : value,
  z.discriminatedUnion("type", [
    z.strictObject({
      ...httpShape,
      type: z.literal("http"),
      /**
       * `ignore` fetches a page although the site's robots.txt asks crawlers not
       * to. A person's decision about one subscription, and recorded with it.
       */
      robots: z.enum(["obey", "ignore"]).optional(),
    }),
    s3Schema,
  ]),
);

const rowsShape = {
  /**
   * A page may have nothing to list and still be read right. Without this no
   * rows is a failure, because it is how a site that changed looks as well.
   */
  allowEmpty: z.boolean().optional(),
};

/** How the content is split into rows, each of which becomes an item. */
const rowsSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("xpath"),
    /** Selects the element around each article. */
    each: selectorSchema,
    ...rowsShape,
  }),
  z.strictObject({
    type: z.literal("json"),
    /** The path to the articles: `data.items[*]`. */
    each: selectorSchema,
    ...rowsShape,
  }),
  // A table, whose rows are the articles.
  z.strictObject({ type: z.literal("parquet"), ...rowsShape }),
]);

/** The rule of a subscription whose URL is not a feed, which has to say it all. */
export const pageRuleSchema = z.strictObject({
  fetch: fetchSchema.optional(),
  rows: rowsSchema,
  fields: fieldRulesSchema
    .refine((fields) => fields.url !== undefined, {
      message: "an article needs one",
      path: ["url"],
    })
    .superRefine((fields, context) => {
      for (const [field, rule] of Object.entries(fields)) {
        if (rule && rule.from === undefined && rule.template === undefined) {
          context.addIssue({
            code: "custom",
            path: [field],
            message: "needs from or template: only a feed has a value of its own to change",
          });
        }
      }
    }),
});
export type PageRule = z.infer<typeof pageRuleSchema>;

/**
 * The rule of a subscription whose URL is a feed: what to send along, and the
 * fields to change. There is nothing to say about robots.txt, which feeds are
 * not asked about.
 */
export const feedRuleSchema = z.strictObject({
  fetch: z.strictObject(httpShape).optional(),
  fields: fieldRulesSchema.optional(),
});
export type FeedRule = z.infer<typeof feedRuleSchema>;
