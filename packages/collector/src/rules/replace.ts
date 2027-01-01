/** What a match writes: some text, or a piece of the match and what is around it. */
type Part = string | ((match: Match) => string);
type Match = {
  text: string;
  captures: (string | undefined)[];
  named: Record<string, string | undefined>;
  at: number;
  value: string;
};

/**
 * `value.replace(pattern, replacement)`, except that it ends at the piece that
 * would make the text longer than it may be and answers with null. The engine's
 * own first writes the whole of it, and with "$`" or a pattern that matches
 * everywhere, a page of text and a rule of two lines are gigabytes.
 *
 * The pattern is only run on a value. Whoever checks a rule compiles it as
 * well, in the process that must not stand still, and a pattern can take
 * forever on no text at all.
 */
export function compileReplacement(
  pattern: string,
  replacement: string,
  maxLength: number,
): (value: string) => string | null {
  const everywhere = new RegExp(pattern, "g");
  let parts: Part[] | undefined;
  return (value) => {
    // Of the result up to here, which only grows: what comes after may still be
    // made shorter.
    let length = 0;
    let end = 0;
    try {
      const replaced = value.replace(everywhere, (text: string, ...rest: unknown[]) => {
        // After the captures come the position and the value, and then the named
        // captures if there are any.
        const at = rest.findLastIndex((one) => typeof one === "number");
        const match: Match = {
          text,
          captures: rest.slice(0, at) as Match["captures"],
          named: (rest[at + 2] ?? {}) as Match["named"],
          at: rest[at] as number,
          value,
        };
        parts ??= partsOf(replacement, at, rest.length > at + 2);
        length += match.at - end;
        end = match.at + text.length;
        let written = "";
        for (const part of parts) {
          const piece = typeof part === "string" ? part : part(match);
          length += piece.length;
          if (length > maxLength) throw new TooLong();
          written += piece;
        }
        return written;
      });
      return replaced.length > maxLength ? null : replaced;
    } catch (error) {
      if (error instanceof TooLong) return null;
      throw error;
    }
  };
}

class TooLong extends Error {}

/** The replacement as `String.prototype.replace` reads it: `$1`, `$<name>`, `$&`. */
function partsOf(replacement: string, count: number, hasNames: boolean): Part[] {
  const parts: Part[] = [];
  const special = hasNames ? /\$(?:[$&`']|\d\d?|<([^>]*)>)/g : /\$(?:[$&`']|\d\d?)/g;
  let end = 0;
  for (const found of replacement.matchAll(special)) {
    parts.push(replacement.slice(end, found.index));
    end = found.index + found[0].length;
    const [, name] = found;
    const sign = found[0].slice(1);
    if (name !== undefined) parts.push(({ named }) => named[name] ?? "");
    else if (sign === "$") parts.push("$");
    else if (sign === "&") parts.push(({ text }) => text);
    else if (sign === "`") parts.push(({ value, at }) => value.slice(0, at));
    else if (sign === "'") parts.push(({ value, at, text }) => value.slice(at + text.length));
    else {
      // "$12" is the first capture and a 2 where there are no twelve.
      const digits = [sign, sign.slice(0, 1)].find((n) => Number(n) >= 1 && Number(n) <= count);
      if (digits === undefined) parts.push(found[0]);
      else {
        parts.push(({ captures: all }) => all[Number(digits) - 1] ?? "");
        end -= sign.length - digits.length;
      }
    }
  }
  parts.push(replacement.slice(end));
  return parts.filter((part) => part !== "");
}
