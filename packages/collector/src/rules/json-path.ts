import { RuleError } from "./fields.ts";

/**
 * JSONPath, as much of RFC 9535 as finding a value takes: names, indexes and
 * `[*]`. Filters and `..` are not in it. What is written with this means the
 * same in the whole of JSONPath, so they can be added.
 */

export type Step = { name: string } | { index: number } | { every: true };

/** `path` as a function from a value to everything the path leads to in it. */
export function compileJsonPath(path: string): (value: unknown) => unknown[] {
  return follow(parseSteps(path));
}

/** Whether a path ends in `[*]` or `.*`, and so means each of several. */
export function takesEach(path: string): boolean {
  const last = parseSteps(path).at(-1);
  return last !== undefined && "every" in last;
}

/** The name a path starts with, or null for one that starts otherwise. */
export function firstName(path: string): string | null {
  const first = parseSteps(path)[0];
  return first !== undefined && "name" in first ? first.name : null;
}

/**
 * Whether what `path` leads to is gone, which is not the same as a list on the
 * way that is there and empty.
 */
export function compileIsGone(path: string): (value: unknown) => boolean {
  const steps = parseSteps(path);
  return (value) => {
    let found = [value];
    for (const step of steps) {
      const next = found.flatMap((at) => take(at, step));
      if (next.length === 0) {
        const isEmptyList =
          "every" in step && found.some((at) => typeof at === "object" && at !== null);
        return !isEmptyList;
      }
      found = next;
    }
    return false;
  };
}

function follow(steps: Step[]): (value: unknown) => unknown[] {
  return (value) => {
    let found = [value];
    for (const step of steps) found = found.flatMap((at) => take(at, step));
    return found;
  };
}

function take(value: unknown, step: Step): unknown[] {
  if (typeof value !== "object" || value === null) return [];
  if ("every" in step) return Object.values(value);
  if ("index" in step) {
    const at = Array.isArray(value) ? value.at(step.index) : undefined;
    return at === undefined ? [] : [at];
  }
  if (Array.isArray(value) || !Object.hasOwn(value, step.name)) return [];
  return [(value as Record<string, unknown>)[step.name]];
}

/** `[0]`, `[-1]`, `[*]`, `['any name']`. */
const BRACKET = /\[\s*(?:(\*)|(-?\d+)|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")\s*\]/y;
/** `.name` and `.*`. A hyphen is a letter here, because there is no arithmetic. */
const DOT = /\.(?:(\*)|([\p{L}\p{N}_$@-]+))/uy;

export function parseSteps(path: string): Step[] {
  // `title` is short for `@.title`, and `[0]` for `@[0]`.
  const text = /^[$@](?=[.[]|$)/.test(path)
    ? path.slice(1)
    : path.startsWith("[")
      ? path
      : `.${path}`;
  const steps: Step[] = [];
  let at = 0;
  const next = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match) at = pattern.lastIndex;
    return match;
  };
  while (at < text.length) {
    const dot = next(DOT);
    if (dot) {
      steps.push(dot[1] ? { every: true } : { name: dot[2] as string });
      continue;
    }
    const bracket = next(BRACKET);
    if (!bracket) {
      const rest = text.slice(at);
      const why = rest.startsWith("..")
        ? '".." is not supported; write the way there'
        : /^\[\s*\?/.test(rest)
          ? "filters are not supported"
          : `it cannot be read from "${rest}" on`;
      throw new RuleError(`"${path}" is not a path this can follow: ${why}`);
    }
    const [, every, index, single, double] = bracket;
    if (every) steps.push({ every: true });
    else if (index !== undefined) steps.push({ index: Number(index) });
    else {
      const name = readName(single, double);
      if (name === null) {
        throw new RuleError(
          `"${path}" is not a path this can follow: the name in ${bracket[0]} cannot be read`,
        );
      }
      steps.push({ name });
    }
  }
  return steps;
}

/** A name as it was written between quotes, or null. Escapes are those of JSON, and `\'`. */
function readName(single: string | undefined, double = ""): string | null {
  const written =
    single?.replace(/\\.|"/g, (piece) => (piece === "\\'" ? "'" : piece === '"' ? '\\"' : piece)) ??
    double;
  try {
    return JSON.parse(`"${written}"`);
  } catch {
    return null;
  }
}

/**
 * Parse JSON without losing digits.
 *
 * Ids of 19 digits are common, JavaScript numbers hold 15, and a URL made of a
 * rounded id leads somewhere else. A number that would not be written the way
 * it was stays the text it was.
 */
export function parseJson(text: string): unknown {
  const keepDigits = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && context?.source !== undefined && String(value) !== context.source
      ? context.source
      : value;
  return JSON.parse(text, keepDigits as Parameters<typeof JSON.parse>[1]);
}
