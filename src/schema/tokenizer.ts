import type { Dialect } from "./types.js";

export interface Token {
  type: "word" | "quoted" | "string" | "number" | "punct";
  /** Identifier/string content with quoting removed; punctuation as written. */
  value: string;
  /** Uppercased value for bare words, empty otherwise, so a quoted "check" never reads as a keyword. */
  upper: string;
}

const MULTI_CHAR_OPERATORS = ["!~~*", "!~*", "!~~", "~~*", "::", "<=", ">=", "<>", "!=", "||", "~*", "!~", "~~", "->"];

export function tokenize(source: string, dialect: Dialect): Token[] {
  const tokens: Token[] = [];
  const text = stripDumpNoise(source);
  let i = 0;

  const readQuoted = (close: string, backslashEscapes: boolean): string => {
    let out = "";
    i++;
    while (i < text.length) {
      const ch = text[i];
      if (backslashEscapes && ch === "\\" && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
      } else if (ch === close) {
        if (text[i + 1] === close) {
          out += close;
          i += 2;
        } else {
          i++;
          return out;
        }
      } else {
        out += ch;
        i++;
      }
    }
    throw new Error(`Unterminated ${close} quote in SQL schema`);
  };

  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (text.startsWith("--", i) || (ch === "#" && dialect === "mysql")) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else if (ch === "'") {
      tokens.push({ type: "string", value: readQuoted("'", dialect === "mysql"), upper: "" });
    } else if ((ch === "E" || ch === "e") && text[i + 1] === "'") {
      i++;
      tokens.push({ type: "string", value: readQuoted("'", true), upper: "" });
    } else if (ch === '"' || ch === "`") {
      tokens.push({ type: "quoted", value: readQuoted(ch, false), upper: "" });
    } else if (ch === "[" && dialect === "sqlite") {
      tokens.push({ type: "quoted", value: readQuoted("]", false), upper: "" });
    } else if (ch === "$" && /^\$\w*\$/.test(text.slice(i, i + 64))) {
      const tag = /^\$\w*\$/.exec(text.slice(i, i + 64))![0];
      const end = text.indexOf(tag, i + tag.length);
      const stop = end === -1 ? text.length : end;
      tokens.push({ type: "string", value: text.slice(i + tag.length, stop), upper: "" });
      i = stop + tag.length;
    } else if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
      const match = /^(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?/.exec(text.slice(i, i + 64))![0];
      tokens.push({ type: "number", value: match, upper: "" });
      i += match.length;
    } else if (/[\p{L}_]/u.test(ch)) {
      let end = i + 1;
      while (end < text.length && /[\p{L}\p{N}_$]/u.test(text[end])) end++;
      const word = text.slice(i, end);
      tokens.push({ type: "word", value: word, upper: word.toUpperCase() });
      i = end;
    } else {
      const op = MULTI_CHAR_OPERATORS.find((o) => text.startsWith(o, i)) ?? ch;
      tokens.push({ type: "punct", value: op, upper: op });
      i += op.length;
    }
  }
  return tokens;
}

/** pg_dump output carries COPY data blocks and psql backslash commands, neither of which is SQL. */
function stripDumpNoise(source: string): string {
  return source
    .replace(/\r\n/g, "\n")
    .replace(/^COPY [^\n]* FROM stdin;\n[\s\S]*?^\\\.$/gm, "")
    .replace(/^\\[^\n]*$/gm, "");
}

/** Split on a punctuation token, ignoring anything nested in parentheses or brackets. */
export function splitTopLevel(tokens: Token[], separator: string): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (token.type === "punct") {
      if (token.value === "(" || token.value === "[") depth++;
      else if (token.value === ")" || token.value === "]") depth--;
      else if (token.value === separator && depth === 0) {
        parts.push([]);
        continue;
      }
    }
    parts[parts.length - 1].push(token);
  }
  return parts.filter((p) => p.length > 0);
}

/** Index of the `)` matching the `(` at `open`. */
export function matchParen(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i].type !== "punct") continue;
    if (tokens[i].value === "(") depth++;
    else if (tokens[i].value === ")" && --depth === 0) return i;
  }
  throw new Error("Unbalanced parentheses in SQL schema");
}

export function tokensToText(tokens: Token[]): string {
  return tokens
    .map((t) => (t.type === "string" ? `'${t.value.replace(/'/g, "''")}'` : t.value))
    .join(" ")
    .replace(/ ?(::|\.) ?/g, "$1")
    .replace(/([([]) /g, "$1")
    .replace(/ ([),\]])/g, "$1")
    .replace(/(\w) ([([])/g, (text, before: string, open: string, at: number, all: string) => (/\b(AND|OR|NOT|IN|ANY|BETWEEN|CHECK|IS)$/i.test(all.slice(0, at + 1)) ? text : before + open));
}
