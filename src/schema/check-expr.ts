import type { Token } from "./tokenizer.js";
import type { Row } from "./types.js";

export type Expr =
  | { type: "literal"; value: string | number | boolean | null }
  | { type: "column"; name: string }
  | { type: "list"; items: Expr[] }
  | { type: "not"; operand: Expr }
  | { type: "logic"; op: "AND" | "OR"; left: Expr; right: Expr }
  | { type: "binary"; op: string; left: Expr; right: Expr }
  | { type: "in"; operand: Expr; list: Expr[] }
  | { type: "isNull"; operand: Expr }
  | { type: "call"; name: string; args: Expr[] };

const COMPARISONS = new Set(["=", "<", ">", "<=", ">=", "<>", "!=", "~", "~*", "!~", "!~*", "~~", "~~*", "!~~", "!~~*"]);
const FUNCTIONS = new Set(["LENGTH", "CHAR_LENGTH", "CHARACTER_LENGTH", "LOWER", "UPPER", "TRIM", "BTRIM", "ABS", "COALESCE"]);

/** Parses a CHECK expression, or returns null if it uses anything outside the supported subset. */
export function parseCheck(tokens: Token[], resolveColumn: (name: string) => string | null): Expr | null {
  try {
    const parser = new CheckParser(tokens, resolveColumn);
    const expr = parser.parseOr();
    return parser.atEnd() ? expr : null;
  } catch {
    return null;
  }
}

class CheckParser {
  private pos = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly resolveColumn: (name: string) => string | null
  ) {}

  atEnd(): boolean {
    return this.pos >= this.tokens.length;
  }

  private isUpper(value: string, offset = 0): boolean {
    return this.tokens[this.pos + offset]?.upper === value;
  }

  private accept(value: string): boolean {
    if (!this.isUpper(value)) return false;
    this.pos++;
    return true;
  }

  private expect(value: string): void {
    if (!this.accept(value)) throw new Error(`expected ${value}`);
  }

  parseOr(): Expr {
    let left = this.parseAnd();
    while (this.accept("OR")) left = { type: "logic", op: "OR", left, right: this.parseAnd() };
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseNot();
    while (this.accept("AND")) left = { type: "logic", op: "AND", left, right: this.parseNot() };
    return left;
  }

  private parseNot(): Expr {
    return this.accept("NOT") ? { type: "not", operand: this.parseNot() } : this.parseComparison();
  }

  private parseComparison(): Expr {
    const left = this.parseAdditive();
    if (this.accept("IS")) {
      const negated = this.accept("NOT");
      const literal = this.accept("NULL") ? null : this.accept("TRUE") ? true : this.accept("FALSE") ? false : undefined;
      if (literal === undefined) throw new Error("unsupported IS");
      const isNull: Expr = { type: "isNull", operand: left };
      const test: Expr =
        literal === null
          ? isNull
          : { type: "logic", op: "AND", left: { type: "not", operand: isNull }, right: { type: "binary", op: "=", left, right: { type: "literal", value: literal } } };
      return negated ? { type: "not", operand: test } : test;
    }
    const negated = this.isUpper("NOT") && this.accept("NOT");
    let result: Expr | undefined;
    if (this.accept("IN")) {
      this.expect("(");
      const list = this.parseList(")");
      result = { type: "in", operand: left, list };
    } else if (this.accept("BETWEEN")) {
      const low = this.parseAdditive();
      this.expect("AND");
      const high = this.parseAdditive();
      result = {
        type: "logic",
        op: "AND",
        left: { type: "binary", op: ">=", left, right: low },
        right: { type: "binary", op: "<=", left, right: high },
      };
    } else if (this.isUpper("LIKE") || this.isUpper("ILIKE")) {
      const op = this.accept("LIKE") ? "~~" : (this.pos++, "~~*");
      result = { type: "binary", op, left, right: this.parseAdditive() };
    } else if (this.accept("REGEXP")) {
      result = { type: "binary", op: "~", left, right: this.parseAdditive() };
    }
    if (result) return negated ? { type: "not", operand: result } : result;
    if (negated) throw new Error("dangling NOT");

    const op = this.tokens[this.pos];
    if (op?.type === "punct" && COMPARISONS.has(op.value)) {
      this.pos++;
      // Postgres stores `x IN (...)` as `x = ANY (ARRAY[...])`.
      if (op.value === "=" && this.accept("ANY")) {
        const list = this.parseAdditive();
        if (list.type !== "list") throw new Error("unsupported ANY");
        return { type: "in", operand: left, list: list.items };
      }
      return { type: "binary", op: op.value, left, right: this.parseAdditive() };
    }
    return left;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (this.isUpper("+") || this.isUpper("-")) {
      const op = this.tokens[this.pos++].value;
      left = { type: "binary", op, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    while (this.isUpper("*") || this.isUpper("/") || this.isUpper("%")) {
      const op = this.tokens[this.pos++].value;
      left = { type: "binary", op, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.accept("-")) {
      const operand = this.parseUnary();
      if (operand.type === "literal" && typeof operand.value === "number") return { type: "literal", value: -operand.value };
      return { type: "binary", op: "-", left: { type: "literal", value: 0 }, right: operand };
    }
    const primary = this.parsePrimary();
    while (this.accept("::")) this.skipCastType();
    return primary;
  }

  private skipCastType(): void {
    this.pos++;
    while (this.accept(".")) this.pos++;
    if (this.accept("VARYING") || this.accept("PRECISION")) {
      // second word of the type name
    } else if ((this.isUpper("WITH") || this.isUpper("WITHOUT")) && this.isUpper("TIME", 1)) this.pos += 3;
    if (this.accept("(")) while (!this.accept(")")) this.pos++;
    while (this.accept("[")) this.expect("]");
  }

  private parseList(close: string): Expr[] {
    const items: Expr[] = [];
    if (this.accept(close)) return items;
    do items.push(this.parseOr());
    while (this.accept(","));
    this.expect(close);
    return items;
  }

  private parsePrimary(): Expr {
    const token = this.tokens[this.pos];
    if (!token) throw new Error("unexpected end");
    if (this.accept("(")) {
      const inner = this.parseOr();
      this.expect(")");
      return inner;
    }
    this.pos++;
    if (token.type === "string") return { type: "literal", value: token.value };
    if (token.type === "number") return { type: "literal", value: Number(token.value) };
    if (token.type === "word") {
      if (token.upper === "TRUE" || token.upper === "FALSE") return { type: "literal", value: token.upper === "TRUE" };
      if (token.upper === "NULL") return { type: "literal", value: null };
      if (token.upper === "ARRAY" && this.accept("[")) return { type: "list", items: this.parseList("]") };
      // MySQL prefixes string literals with their charset: _utf8mb4'x'.
      if (token.value.startsWith("_") && this.tokens[this.pos]?.type === "string") return this.parsePrimary();
      if (this.isUpper("(")) {
        if (!FUNCTIONS.has(token.upper)) throw new Error(`unsupported function ${token.value}`);
        this.pos++;
        return { type: "call", name: token.upper, args: this.parseList(")") };
      }
    }
    if (token.type === "word" || token.type === "quoted") {
      let name = token.value;
      while (this.accept(".")) name = this.tokens[this.pos++].value;
      const column = this.resolveColumn(name);
      if (column === null) throw new Error(`unknown column ${name}`);
      return { type: "column", name: column };
    }
    throw new Error(`unexpected ${token.value}`);
  }
}

/** Evaluates with SQL's three-valued logic; null means UNKNOWN. */
export function evaluate(expr: Expr, row: Row): unknown {
  switch (expr.type) {
    case "literal":
      return expr.value;
    case "column":
      return row[expr.name] ?? null;
    case "list":
      return expr.items.map((item) => evaluate(item, row));
    case "isNull":
      return evaluate(expr.operand, row) === null;
    case "not": {
      const value = toBool(evaluate(expr.operand, row));
      return value === null ? null : !value;
    }
    case "logic": {
      const left = toBool(evaluate(expr.left, row));
      const right = toBool(evaluate(expr.right, row));
      if (expr.op === "AND") return left === false || right === false ? false : left === null || right === null ? null : true;
      return left === true || right === true ? true : left === null || right === null ? null : false;
    }
    case "in": {
      const value = evaluate(expr.operand, row);
      if (value === null) return null;
      const items = expr.list.map((item) => evaluate(item, row));
      if (items.some((item) => item !== null && compare(value, item) === 0)) return true;
      return items.includes(null) ? null : false;
    }
    case "call": {
      const args = expr.args.map((arg) => evaluate(arg, row));
      if (expr.name === "COALESCE") return args.find((a) => a !== null) ?? null;
      if (args[0] === null || args[0] === undefined) return null;
      if (expr.name === "ABS") return Math.abs(Number(args[0]));
      const text = String(args[0]);
      if (expr.name === "LOWER") return text.toLowerCase();
      if (expr.name === "UPPER") return text.toUpperCase();
      if (expr.name === "TRIM" || expr.name === "BTRIM") return text.trim();
      return [...text].length;
    }
    case "binary":
      return evaluateBinary(expr.op, evaluate(expr.left, row), evaluate(expr.right, row));
  }
}

/** A CHECK rejects a row only when it is definitely false; NULL passes. */
export function passesCheck(expr: Expr, row: Row): boolean {
  return toBool(evaluate(expr, row)) !== false;
}

export function columnsIn(expr: Expr): string[] {
  const names = new Set<string>();
  const walk = (node: Expr): void => {
    if (node.type === "column") names.add(node.name);
    else if (node.type === "list") node.items.forEach(walk);
    else if (node.type === "call") node.args.forEach(walk);
    else if (node.type === "not" || node.type === "isNull") walk(node.operand);
    else if (node.type === "in") [node.operand, ...node.list].forEach(walk);
    else if (node.type === "logic" || node.type === "binary") [node.left, node.right].forEach(walk);
  };
  walk(expr);
  return [...names];
}

function evaluateBinary(op: string, left: unknown, right: unknown): unknown {
  if (left === null || right === null) return null;
  switch (op) {
    case "+":
      return Number(left) + Number(right);
    case "-":
      return Number(left) - Number(right);
    case "*":
      return Number(left) * Number(right);
    case "/":
      return Number(right) === 0 ? null : Number(left) / Number(right);
    case "%":
      return Number(right) === 0 ? null : Number(left) % Number(right);
    case "=":
      return compare(left, right) === 0;
    case "<>":
    case "!=":
      return compare(left, right) !== 0;
    case "<":
      return compare(left, right) < 0;
    case ">":
      return compare(left, right) > 0;
    case "<=":
      return compare(left, right) <= 0;
    case ">=":
      return compare(left, right) >= 0;
  }
  const negated = op.startsWith("!");
  const base = negated ? op.slice(1) : op;
  const flags = base.endsWith("*") ? "iu" : "u";
  const pattern = base.startsWith("~~") ? likeToRegex(String(right)) : String(right);
  return new RegExp(pattern, base.startsWith("~~") ? flags + "s" : flags).test(String(left)) !== negated;
}

function likeToRegex(pattern: string): string {
  return `^${pattern.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".")}$`;
}

function compare(left: unknown, right: unknown): number {
  if (typeof left === "number" || typeof right === "number") {
    // Decimals are exact in the database but not in JS, so 0.1 + 0.2 must still equal 0.3.
    const difference = Number(left) - Number(right);
    return Math.abs(difference) <= 1e-9 * Math.max(1, Math.abs(Number(left))) ? 0 : Math.sign(difference);
  }
  if (typeof left === "boolean" || typeof right === "boolean") return Number(toBool(left)) - Number(toBool(right));
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function toBool(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value === "t" || value === "true";
  return Boolean(value);
}
