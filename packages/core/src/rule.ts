import { z } from "zod";

import { timeZoneOffsetMinutes } from "./date.ts";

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

/** How the content is had. More ways than HTTP come here, told apart by `type`. */
const fetchSchema = z.strictObject({
  type: z.literal("http").default("http"),
  /**
   * `ignore` fetches a page although the site's robots.txt asks crawlers not
   * to. A person's decision about one subscription, and recorded with it.
   */
  robots: z.enum(["obey", "ignore"]).optional(),
});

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

/** The rule of a subscription whose URL is a feed: only the fields to change. */
export const feedRuleSchema = z.strictObject({ fields: fieldRulesSchema.optional() });
export type FeedRule = z.infer<typeof feedRuleSchema>;
