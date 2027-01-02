import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { parquetWriteBuffer, schemaFromColumnData } from "hyparquet-writer";

/** FLOATS is a list of single-precision numbers. */
export type ColumnType = "STRING" | "TIMESTAMP" | "BOOLEAN" | "INT32" | "DOUBLE" | "FLOATS";
export type Schema = Record<string, ColumnType>;

// A column a row leaves out — the key absent, or the value null or undefined —
// is written as null. Every other value is checked against the declared column
// type and never coerced on a type mismatch: a string where INT32 belongs is a
// bug in the caller, not something to fix up.
const validators: Record<ColumnType, (value: unknown) => boolean> = {
  STRING: (value) => typeof value === "string",
  TIMESTAMP: (value) => value instanceof Date && !Number.isNaN(value.getTime()),
  BOOLEAN: (value) => typeof value === "boolean",
  INT32: (value) =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= -2147483648 &&
    value <= 2147483647,
  DOUBLE: (value) => typeof value === "number" && Number.isFinite(value),
  FLOATS: (value) => Array.isArray(value) && value.every(Number.isFinite),
};

function checkValue(rowIndex: number, name: string, type: ColumnType, value: unknown): void {
  if (validators[type](value)) return;
  const actual =
    value instanceof Date
      ? Number.isNaN(value.getTime())
        ? "invalid Date"
        : "Date"
      : typeof value;
  // rowIndex is the row's 0-based position in the input array.
  throw new Error(`row ${rowIndex}, column "${name}": expected ${type}, got ${actual}`);
}

/** Write row objects as a single Parquet file. TIMESTAMP columns take Date. */
export function writeParquet(rows: Record<string, unknown>[], schema: Schema): Uint8Array {
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!Object.hasOwn(schema, key)) {
        throw new Error(`column "${key}" is not declared in the schema`);
      }
    }
  }

  const columnData = Object.entries(schema).map(([name, type]) => ({
    name,
    data: rows.map((row, rowIndex) => {
      const value = row[name];
      if (value === null || value === undefined) return null;
      checkValue(rowIndex, name, type, value);
      return value;
    }),
  }));

  const columns = Object.entries(schema).flatMap(([name, type]) =>
    type === "FLOATS" ? listOfFloats(name) : columnOf(name, type),
  );
  const root = { name: "root", num_children: columnData.length };
  return new Uint8Array(
    parquetWriteBuffer({ schema: [root, ...columns], columnData, codec: "SNAPPY" }),
  );
}

type SchemaElement = ReturnType<typeof schemaFromColumnData>[number];

function columnOf(name: string, type: Exclude<ColumnType, "FLOATS">): SchemaElement[] {
  return schemaFromColumnData({ columnData: [{ name, type, data: [] }] }).slice(1);
}

/** The three levels that the Parquet format gives a list, which the writer does not know by name. */
function listOfFloats(name: string): SchemaElement[] {
  return [
    { name, repetition_type: "OPTIONAL", converted_type: "LIST", num_children: 1 },
    { name: "list", repetition_type: "REPEATED", num_children: 1 },
    { name: "element", type: "FLOAT", repetition_type: "REQUIRED" },
  ];
}

/** Read a Parquet file back to row objects; TIMESTAMP columns come back as Date. */
export async function readParquet(bytes: Uint8Array): Promise<Record<string, unknown>[]> {
  const file = {
    byteLength: bytes.byteLength,
    // Slice the backing buffer at byteOffset: this works whether bytes is a
    // Buffer — whose slice is a view, so .buffer can be a larger pool — or
    // any other Uint8Array view.
    slice: (start: number, end?: number) =>
      bytes.buffer.slice(
        bytes.byteOffset + start,
        bytes.byteOffset + (end ?? bytes.byteLength),
      ) as ArrayBuffer,
  };
  return parquetReadObjects({ file, compressors });
}
