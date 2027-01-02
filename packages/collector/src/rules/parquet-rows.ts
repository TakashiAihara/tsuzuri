import type { FieldRule, FieldRules, PageRule } from "@tsuzuri/core";
import { parquetMetadataAsync, parquetReadObjects, parquetSchema } from "hyparquet";
import { compressors } from "hyparquet-compressors";

import type { ReadableDocument } from "../read-apart.ts";
import { parseTemplate, RuleError } from "./fields.ts";
import { firstName, parseJson, parseSteps, type Step } from "./json-path.ts";
import { pathSelectors } from "./json-rows.ts";
import { compileRowReader, type RowReader } from "./rows.ts";

type ParquetRows = Extract<PageRule["rows"], { type: "parquet" }>;
type Row = Record<string, unknown>;

/** More than anybody reads. A table of this size is there to be queried. */
const MAX_ROWS = 10_000;
/** Packed well, a small file can hold any amount. */
const MAX_UNPACKED_BYTES = 200_000_000;
/** Of a decimal. Databases stop at 38 digits or at 76. */
const MAX_SCALE = 1000;

/**
 * A table, of which each row is an article. A row is read as the object it
 * would be in JSON, so that selectors are the same paths, into nested columns
 * as well.
 */
export function compileParquetRows(rule: ParquetRows, fields: FieldRules): RowReader {
  const needed = Object.entries(fields).flatMap(([field, one]) => (one ? [{ field, one }] : []));
  const names = needed.flatMap(({ one }) => selectorsOf(one).map(firstName));
  // Of a selector that does not start with a name nobody can tell what it takes.
  const wanted = names.includes(null) ? null : new Set(names as string[]);
  return compileRowReader<unknown>({
    accept: "application/vnd.apache.parquet, */*;q=0.8",
    allowEmpty: rule.allowEmpty ?? false,
    fields,
    language: pathSelectors,
    async split(documents) {
      const rows: Row[] = [];
      const schemas: SchemaTree[] = [];
      for (const document of documents) {
        const table = await readTable(document, wanted, MAX_ROWS - rows.length);
        for (const row of table.rows) rows.push(row);
        schemas.push(table.schema);
      }
      // A table says which columns it has. One that lost its pictures is not
      // one in which no article has a picture. An older file may lack a column
      // that was added since, so it is enough when any of them has it.
      for (const { field, one } of documents.length > 0 ? needed : []) {
        const missing = missingColumns(one, schemas);
        if (missing.length > 0) {
          const columns = new Set(
            schemas.flatMap(({ children }) => children.map(({ element }) => element.name)),
          );
          throw new RuleError(
            `fields.${field}: there is no column ${missing.join(" or ")}, ` +
              `only ${[...columns].join(", ").slice(0, 300)}`,
          );
        }
      }
      return {
        rows,
        baseUrl: documents[0]?.url ?? "",
        emptiness: () => "the table has no rows",
      };
    },
    deliver: (row) => row,
  });
}

function selectorsOf({ from, template }: FieldRule): string[] {
  if (from !== undefined) return [from].flat();
  return parseTemplate(template ?? "").flatMap((part) =>
    typeof part === "string" ? [] : [part.selector],
  );
}

/** The columns a field cannot do without and that are not there. */
function missingColumns(rule: FieldRule, schemas: SchemaTree[]): string[] {
  const isGone = (selector: string) => {
    const steps = parseSteps(selector);
    return !schemas.some((schema) => hasColumn(schema, steps));
  };
  const gone = selectorsOf(rule).filter(isGone);
  // A template takes all of its selectors. Of several in `from` one will do.
  if (rule.from === undefined) return gone.slice(0, 1);
  return gone.length === [rule.from].flat().length ? gone : [];
}

/** Whether the schema has the column a path names, or cannot tell. */
function hasColumn(schema: SchemaTree, steps: Step[]): boolean {
  let column = schema;
  for (const step of steps) {
    const values = inside(column);
    if (values !== column) {
      column = values;
      continue;
    }
    // Of anything but a struct, such as JSON or a VARIANT, no schema says what is in it.
    const { type, converted_type, logical_type, repetition_type } = column.element;
    const isStruct = !(type ?? converted_type ?? logical_type) && repetition_type !== "REPEATED";
    if (!isStruct || !("name" in step)) return true;
    const child = column.children.find(({ element }) => element.name === step.name);
    if (!child) return false;
    column = child;
  }
  return true;
}

const MAGIC = "PAR1";

/** The rows of a table, with those of the `wanted` columns that it has, or all. */
async function readTable(
  { body, url }: ReadableDocument,
  wanted: ReadonlySet<string> | null,
  maxRows: number,
): Promise<{ rows: Row[]; schema: SchemaTree }> {
  const starts = new TextDecoder().decode(body.subarray(0, 40));
  if (!starts.startsWith(MAGIC)) {
    throw new RuleError(`${nameOf(url)} is not a Parquet file; it starts with "${starts}"`);
  }
  const file = {
    byteLength: body.byteLength,
    // Of the memory itself: the slice of a Buffer is only a view of it.
    slice: (start: number, end = body.byteLength) =>
      body.buffer.slice(body.byteOffset + start, body.byteOffset + end) as ArrayBuffer,
  };
  try {
    const metadata = await parquetMetadataAsync(file, { parsers });
    // Said twice in a file, and it is the groups that are read.
    const inGroups = metadata.row_groups.map((group) => Number(group.num_rows));
    const counts = [Number(metadata.num_rows), inGroups.reduce((sum, count) => sum + count, 0)];
    if (Math.max(...counts) > maxRows) {
      throw new RuleError(
        `there are more than ${MAX_ROWS} rows, which is not read; subscribe to smaller files, or fewer of them`,
      );
    }
    for (const element of metadata.schema) {
      const type = element.logical_type?.type;
      // The old way to say it, which a writer may leave out, is the one that is read.
      if (type === "LIST" || type === "MAP") element.converted_type = type;
    }
    const scales = takeDecimals(metadata.schema);
    const schema = parquetSchema(metadata);
    const read = schema.children.filter(({ element }) => wanted?.has(element.name) ?? true);
    const rows = await parquetReadObjects({
      file,
      metadata,
      parsers,
      // What is text in a column that does not say so is found out below.
      utf8: false,
      compressors: withinLimit(MAX_UNPACKED_BYTES),
      columns: read.map(({ element }) => element.name),
    });
    return {
      rows: rows.map((row) =>
        Object.fromEntries(
          read.map((column) => {
            const { name } = column.element;
            return [name, asJson(row[name], column, scales)];
          }),
        ),
      ),
      schema,
    };
  } catch (error) {
    if (error instanceof RuleError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new RuleError(`${nameOf(url)} could not be read as Parquet: ${reason}`);
  }
}

/** The name of a file for a message, without the address, which can be long. */
function nameOf(url: string): string {
  const name = new URL(url).pathname.split("/").at(-1) || "the answer";
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

type Parsers = NonNullable<Parameters<typeof parquetReadObjects>[0]["parsers"]>;

const parsers: Parsers = {
  // A day is not the moment it starts in London: which it is depends on the
  // zone, and that is the rule's to say.
  dateFromDays: (days) => {
    const date = new Date(days * 86_400_000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
  },
  // What is in such a column was never checked to be JSON.
  jsonFromBytes: (bytes) => {
    const text = bytes && new TextDecoder().decode(bytes);
    try {
      return parseJson(text);
    } catch {
      return text;
    }
  },
};

type SchemaTree = ReturnType<typeof parquetSchema>;
type SchemaElement = SchemaTree["element"];
/** How many digits after the point the numbers of a column have. */
type Scales = ReadonlyMap<SchemaElement, number>;

/**
 * Makes plain numbers of the decimals in a schema and says what they were. As
 * what they are they would be read into JavaScript numbers, which hold 15
 * digits, and databases that have no other large integer export ids as such.
 */
function takeDecimals(schema: SchemaElement[]): Scales {
  const scales = new Map<SchemaElement, number>();
  for (const element of schema) {
    const logical = element.logical_type?.type === "DECIMAL" ? element.logical_type : null;
    if (element.converted_type !== "DECIMAL" && !logical) continue;
    const scale = element.scale ?? logical?.scale ?? 0;
    if (scale < 0 || scale > MAX_SCALE) {
      throw new RuleError(
        `a number in ${element.name} cannot have ${scale} digits after the point`,
      );
    }
    scales.set(element, scale);
    delete element.converted_type;
    delete element.logical_type;
  }
  return scales;
}

/** What the values in a list or a map are, by the schema; the column itself for any other. */
function inside(column: SchemaTree): SchemaTree {
  const [repeated, ...more] = column.children;
  if (repeated?.element.repetition_type !== "REPEATED" || more.length > 0) return column;
  const { converted_type: type } = column.element;
  if (type === "LIST") {
    const [only, ...others] = repeated.children;
    return only && others.length === 0 ? only : repeated;
  }
  return type === "MAP" ? (repeated.children[1] ?? column) : column;
}

/** A value of a table as JSON would have it. */
function asJson(value: unknown, column: SchemaTree | undefined, scales: Scales): unknown {
  if (value === undefined || value === null) return null;
  const { element } = column ?? {};
  const scale = element && scales.get(element);
  if (Array.isArray(value)) {
    const each = column && inside(column);
    return value.map((one) => asJson(one, each, scales));
  }
  if (scale !== undefined) return writeDecimal(value, scale);
  // Ids keep all their digits.
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const written = value.toISOString();
    const type = element?.logical_type;
    // As a clock on some wall showed it. Which zone that was is for the rule to say.
    return type?.type === "TIMESTAMP" && !type.isAdjustedToUTC ? written.slice(0, -1) : written;
  }
  if (value instanceof Uint8Array) {
    return element?.type === "BYTE_ARRAY" ? textOrHex(value) : Buffer.from(value).toString("hex");
  }
  if (ArrayBuffer.isView(value)) {
    return asJson(Array.from(value as unknown as ArrayLike<unknown>), column, scales);
  }
  if (typeof value === "object") {
    const values = column && inside(column);
    const typeOf = (name: string) =>
      values === column ? column?.children.find((child) => child.element.name === name) : values;
    return Object.fromEntries(
      Object.entries(value).map(([name, one]) => [name, asJson(one, typeOf(name), scales)]),
    );
  }
  return value;
}

/** Many writers do not say of a text that it is one. What is none is a hash or the like. */
function textOrHex(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return Buffer.from(bytes).toString("hex");
  }
}

/** `1234` with two digits after the point as `12.34`. */
function writeDecimal(value: unknown, scale: number): string {
  const unscaled =
    value instanceof Uint8Array
      ? BigInt.asIntN(value.length * 8, BigInt(`0x0${Buffer.from(value).toString("hex")}`))
      : BigInt(value as number | bigint);
  const digits = String(unscaled < 0n ? -unscaled : unscaled).padStart(scale + 1, "0");
  const point = digits.length - scale;
  const fraction = scale > 0 ? `.${digits.slice(point)}` : "";
  return `${unscaled < 0n ? "-" : ""}${digits.slice(0, point)}${fraction}`;
}

/** The decompressors, which stop once there is more than `limit` in all. */
function withinLimit(limit: number): typeof compressors {
  let left = limit;
  return Object.fromEntries(
    Object.entries(compressors).map(([codec, decompress]) => [
      codec,
      (input: Uint8Array, length: number) => {
        left -= length;
        if (left < 0) throw new RuleError(`there are more than ${limit} bytes in it, unpacked`);
        return decompress(input, length);
      },
    ]),
  );
}
