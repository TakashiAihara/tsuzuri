import xpath from "xpath";

import { RuleError } from "./fields.ts";

/**
 * XPath 1.0 over trees that are not a browser's.
 *
 * 1.0 because that is what browsers' "copy XPath" gives, what other readers
 * take, and what most people who know XPath know.
 */

const ELEMENT = 1;
const ATTRIBUTE = 2;
const TEXT = 3;
const DOCUMENT = 9;

type Name = { name: string; prefix: string | null; local: string };

function nameOf(name: string): Name {
  const colon = name.indexOf(":");
  return colon > 0
    ? { name, prefix: name.slice(0, colon), local: name.slice(colon + 1) }
    : { name, prefix: null, local: name };
}

/** Attributes are read the way a browser's are, by index through a method. */
class Attributes<O> extends Array<XNode<O>> {
  item(index: number): XNode<O> | null {
    return this[index] ?? null;
  }
}

/**
 * As much of a DOM node as evaluating XPath takes. `O` is what the node was
 * made from, for whoever needs more of it than XPath does.
 */
export class XNode<O = unknown> {
  readonly nodeName: string;
  readonly localName: string;
  readonly prefix: string | null;
  /** The prefix itself; see `namespaces` below. */
  readonly namespaceURI: string | null;
  readonly childNodes: XNode<O>[] = [];
  readonly attributes = new Attributes<O>();
  nextSibling: XNode<O> | null = null;
  previousSibling: XNode<O> | null = null;

  private constructor(
    readonly nodeType: number,
    { name, prefix, local }: Name,
    readonly nodeValue: string | null,
    /** Null for an attribute, which has an owner instead. */
    readonly parentNode: XNode<O> | null,
    readonly ownerElement: XNode<O> | null,
    readonly ownerDocument: XNode<O> | null,
    /** Where it comes in the document, counting nodes. */
    readonly order: number,
    readonly origin: O | null,
  ) {
    this.nodeName = name;
    this.prefix = prefix;
    this.localName = local;
    this.namespaceURI = prefix;
  }

  /** Counts the nodes of a document, on the document. */
  private made = 0;

  static document<O>(origin: O | null = null): XNode<O> {
    return new XNode<O>(DOCUMENT, nameOf("#document"), null, null, null, null, 0, origin);
  }

  private next(): { document: XNode<O>; order: number } {
    const document = this.ownerDocument ?? this;
    document.made += 1;
    return { document, order: document.made };
  }

  private append(type: number, name: Name, value: string | null, origin: O | null): XNode<O> {
    const { document, order } = this.next();
    const node = new XNode<O>(type, name, value, this, null, document, order, origin);
    const last = this.childNodes.at(-1);
    if (last) {
      last.nextSibling = node;
      node.previousSibling = last;
    }
    this.childNodes.push(node);
    return node;
  }

  appendElement(name: string, origin: O | null = null): XNode<O> {
    return this.append(ELEMENT, nameOf(name), null, origin);
  }

  appendText(text: string, origin: O | null = null): XNode<O> {
    return this.append(TEXT, nameOf("#text"), text, origin);
  }

  /** Before any child, so that attributes come first in document order. */
  setAttribute(name: string, value: string): void {
    const { document, order } = this.next();
    this.attributes.push(
      new XNode<O>(ATTRIBUTE, nameOf(name), value, null, this, document, order, null),
    );
  }

  get firstChild(): XNode<O> | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): XNode<O> | null {
    return this.childNodes.at(-1) ?? null;
  }
  get documentElement(): XNode<O> | null {
    return this.childNodes.find((node) => node.nodeType === ELEMENT) ?? null;
  }
  getAttribute(name: string): string | null {
    return this.attributes.find((attribute) => attribute.nodeName === name)?.nodeValue ?? null;
  }
  getElementById(id: string): XNode<O> | null {
    if (this.isElement && this.getAttribute("id") === id) return this;
    for (const child of this.childNodes) {
      const found = child.getElementById(id);
      if (found) return found;
    }
    return null;
  }
  get data(): string | null {
    return this.nodeValue;
  }
  get value(): string | null {
    return this.nodeValue;
  }
  get isElement(): boolean {
    return this.nodeType === ELEMENT;
  }

  /** What XPath calls the string value: of an element, all text inside it. */
  get text(): string {
    if (this.nodeValue !== null) return this.nodeValue;
    let text = "";
    for (const child of this.childNodes) text += child.text;
    return text;
  }

  /** Without it the library compares two nodes by walking their siblings. */
  compareDocumentPosition(other: XNode<O>): number {
    const PRECEDING = 2;
    const FOLLOWING = 4;
    if (other === this) return 0;
    return other.order < this.order ? PRECEDING : FOLLOWING;
  }
}

/** The nodes an expression selected, or the value it computed. */
export type XPathResult<O> = { nodes: XNode<O>[] } | { value: string };

export type CompiledXPath = {
  evaluate: <O>(node: XNode<O>) => XPathResult<O>;
};

/**
 * A prefix is its own namespace: `media:thumbnail` finds the elements written
 * `media:thumbnail`. People write the name they see, and a rule has no place
 * to declare what a prefix stands for.
 */
const namespaces = (prefix: string) => prefix;

/** What may stand before a bracket: the functions there are, and what is no function. */
const CALLABLE: ReadonlySet<string> = new Set(
  (
    "last position count id local-name namespace-uri name string concat starts-with contains " +
    "substring-before substring-after substring string-length normalize-space translate boolean " +
    "not true false number sum floor ceiling round " +
    "node text comment processing-instruction and or div mod"
  ).split(" "),
);

/**
 * A name called in the expression that means nothing, or null. The library only
 * notices when it evaluates the call, which in `//a[lower-case(.)]` it does not
 * do until a page has an `a`.
 */
function unknownFunction(expression: string): string | null {
  const withoutText = expression.replace(/"[^"]*"|'[^']*'/g, "''");
  for (const [, name] of withoutText.matchAll(/([\w:.-]+)\s*\(/g)) {
    // `1-count(b)` is a subtraction.
    const called = name
      ?.replace(/^[\d.-]+/, "")
      .split("::")
      .at(-1);
    if (called && !CALLABLE.has(called)) return called;
  }
  return null;
}

/** A parsed expression as the library has it: the evaluator, the whole, its parts. */
type Parsed = xpath.XPathEvaluator & { expression: { expression: unknown } };

/** Every call and variable in an expression, as an expression of its own. */
function callsAndVariables(parsed: Parsed): xpath.XPathEvaluator[] {
  const found: xpath.XPathEvaluator[] = [];
  const look = (part: unknown): void => {
    if (typeof part !== "object" || part === null) return;
    if ("functionName" in part || "variable" in part) {
      const whole = Object.create(parsed.expression, { expression: { value: part } });
      found.push(Object.create(parsed, { expression: { value: whole } }));
    }
    for (const inside of Object.values(part)) look(inside);
  };
  look(parsed.expression.expression);
  return found;
}

const isNodeSet = (value: object): value is xpath.XPathNodeSet => "toArray" in value;

export type XPathOptions = {
  /** Names match in any case, as they do in HTML. */
  html?: boolean;
};

export function compileXPath(expression: string, options: XPathOptions = {}): CompiledXPath {
  let parsed: xpath.XPathEvaluator;
  try {
    parsed = xpath.parse(expression);
  } catch (error) {
    throw new RuleError(`"${expression}" is not XPath 1.0: ${firstLine(error)}`);
  }
  const unknown = unknownFunction(expression);
  if (unknown) throw new RuleError(`"${expression}" calls ${unknown}(), which is not supported`);
  const compiled: CompiledXPath = {
    evaluate<O>(node: XNode<O>): XPathResult<O> {
      let result: xpath.XPathEvaluationResult;
      try {
        result = parsed.evaluate({
          node: node as unknown as Node,
          namespaces,
          ...(options.html ? { isHtml: true } : {}),
        });
      } catch (error) {
        throw new RuleError(`"${expression}" cannot be evaluated: ${firstLine(error)}`);
      }
      if (isNodeSet(result)) return { nodes: result.toArray() as unknown as XNode<O>[] };
      return { value: result.stringValue() };
    },
  };
  // Too few arguments, or a variable, only show when it is evaluated. Better
  // while the rule is being written.
  const node = XNode.document().appendElement("x");
  compiled.evaluate(node);
  // By themselves as well: one in a predicate is not reached without a node.
  try {
    for (const part of callsAndVariables(parsed as Parsed)) {
      part.evaluate({ node: node as unknown as Node, namespaces });
    }
  } catch (error) {
    throw new RuleError(`"${expression}" cannot be evaluated: ${firstLine(error)}`);
  }
  return compiled;
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? "";
}

const OPERATORS: ReadonlySet<string> = new Set(["and", "or", "div", "mod", "*"]);

/**
 * A path in the expression that starts from the top of the document, or null.
 * One in brackets of its own does not count: `(//h1)[1]` says that the top is
 * meant.
 */
export function pathFromTop(expression: string): string | null {
  const tokens = [...expression.matchAll(/"[^"]*"|'[^']*'|[\p{L}_][\p{L}\p{N}_:.-]*|\/\/?|\S/gu)];
  /** For each open bracket, whether it is around a path on purpose. */
  const open: boolean[] = [];
  let before: string | undefined;
  /** Whether what comes next starts something, rather than goes on from `before`. */
  let starts = true;
  for (const { 0: token, index } of tokens) {
    const isCall = !starts && /^[\p{L}_]/u.test(before ?? "");
    if (token === "(") open.push((open.at(-1) ?? false) || !isCall);
    else if (token === ")") open.pop();
    if (token.startsWith("/") && starts && !open.at(-1)) {
      return pathAt(expression, index);
    }
    // `div` is also the name of an element. It is an operator only after
    // something that is complete, which is how XPath itself tells them apart.
    // `parent::` and `svg:` wait for a name as well, or for the `*` that is any.
    const isComplete: boolean = !starts && !/^[/@]|:$/.test(before ?? "");
    starts = /^[(,|=<>+[-]$/.test(token) || (isComplete && OPERATORS.has(token));
    before = token;
  }
  return null;
}

/** The path that starts at `start`, with what is in its brackets. */
function pathAt(expression: string, start: number): string {
  let depth = 0;
  const pieces = /"[^"]*"|'[^']*'|./gsu;
  pieces.lastIndex = start;
  for (let piece = pieces.exec(expression); piece; piece = pieces.exec(expression)) {
    const [text] = piece;
    if (depth === 0 && /^[\s|,)\]=<>!+]$/.test(text)) return expression.slice(start, piece.index);
    if (text === "(" || text === "[") depth += 1;
    if (text === ")" || text === "]") depth -= 1;
  }
  return expression.slice(start);
}

/**
 * Whether the expression is a path from the top and nothing else, such as
 * `(//h1)[1]/a`, so that it finds the same wherever it is asked.
 */
export function selectsFromTop(expression: string): boolean {
  const [, inside, steps] =
    /^\(\s*(\/[^()|]*)\)((?:\[[^\]]*\]|\/\/?[\w@*:-]+)*)$/.exec(expression) ?? [];
  return inside !== undefined && steps !== undefined;
}
