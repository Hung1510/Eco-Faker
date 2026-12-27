import { parseCheck, type Expr } from "./check-expr.js";
import { matchParen, splitTopLevel, tokenize, tokensToText, type Token } from "./tokenizer.js";
import { findColumn, findTable, type ColumnDef, type ColumnKind, type DatabaseSchema, type Dialect, type TableDef } from "./types.js";

const DEFAULT_SCHEMAS = new Set(["public", "main", "dbo"]);

const KIND_BY_TYPE: Record<string, ColumnKind> = {
  INT: "integer", INTEGER: "integer", INT2: "integer", INT4: "integer", INT8: "integer", BIGINT: "integer", SMALLINT: "integer",
  TINYINT: "integer", MEDIUMINT: "integer", SERIAL: "integer", BIGSERIAL: "integer", SMALLSERIAL: "integer", SERIAL4: "integer",
  SERIAL8: "integer", YEAR: "integer",
  DECIMAL: "decimal", NUMERIC: "decimal", DEC: "decimal", FIXED: "decimal", MONEY: "decimal",
  REAL: "float", FLOAT: "float", FLOAT4: "float", FLOAT8: "float", DOUBLE: "float",
  BOOL: "boolean", BOOLEAN: "boolean",
  TEXT: "string", VARCHAR: "string", CHAR: "string", CHARACTER: "string", NVARCHAR: "string", NCHAR: "string", BPCHAR: "string",
  CITEXT: "string", CLOB: "string", TINYTEXT: "string", MEDIUMTEXT: "string", LONGTEXT: "string", NAME: "string", STRING: "string",
  TSVECTOR: "string",
  UUID: "uuid",
  DATE: "date", TIME: "time", TIMETZ: "time", TIMESTAMP: "timestamp", TIMESTAMPTZ: "timestamp", DATETIME: "timestamp",
  INTERVAL: "interval",
  JSON: "json", JSONB: "json",
  BYTEA: "binary", BLOB: "binary", TINYBLOB: "binary", MEDIUMBLOB: "binary", LONGBLOB: "binary", BINARY: "binary", VARBINARY: "binary",
  ENUM: "enum", SET: "enum",
  INET: "inet",
  VECTOR: "vector",
};

const INTEGER_RANGES: Record<string, [number, number]> = {
  TINYINT: [-128, 127], SMALLINT: [-32768, 32767], INT2: [-32768, 32767], SMALLSERIAL: [1, 32767], MEDIUMINT: [-8388608, 8388607],
  INT: [-2147483648, 2147483647], INTEGER: [-2147483648, 2147483647], INT4: [-2147483648, 2147483647],
  SERIAL: [1, 2147483647], YEAR: [1901, 2155],
};

const COLUMN_CONSTRAINT_WORDS = new Set([
  "NOT", "NULL", "DEFAULT", "PRIMARY", "UNIQUE", "REFERENCES", "CHECK", "CONSTRAINT", "GENERATED", "AS", "AUTO_INCREMENT",
  "AUTOINCREMENT", "COLLATE", "COMMENT", "ON", "KEY", "CHARSET", "STORED", "VIRTUAL", "DEFERRABLE", "INITIALLY", "INVISIBLE", "VISIBLE",
]);

interface PendingCheck {
  table: TableDef;
  tokens: Token[];
  /** Domain checks refer to the column as VALUE. */
  valueColumn?: string;
}

interface DomainDef {
  type: Token[];
  checks: Token[][];
  notNull: boolean;
}

/** Best guess from syntax only one dialect uses. Postgres is the fallback. */
export function detectDialect(source: string): Dialect {
  const code = source.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, "");
  if (/`|\bAUTO_INCREMENT\b|\bENGINE\s*=|\bUNSIGNED\b/i.test(code)) return "mysql";
  if (/\bAUTOINCREMENT\b|\bWITHOUT\s+ROWID\b|^\s*PRAGMA\b|\)\s*STRICT\s*;/im.test(code)) return "sqlite";
  return "postgres";
}

export function parseSqlSchema(source: string, dialect: Dialect = detectDialect(source)): DatabaseSchema {
  return new SqlSchemaParser(dialect).parse(source);
}

class SqlSchemaParser {
  private readonly schema: DatabaseSchema;
  private readonly enums = new Map<string, string[]>();
  private readonly domains = new Map<string, DomainDef>();
  private readonly pendingChecks: PendingCheck[] = [];

  constructor(private readonly dialect: Dialect) {
    this.schema = { source: "sql", dialect, tables: [], warnings: [] };
  }

  parse(source: string): DatabaseSchema {
    const statements = splitTopLevel(tokenize(source, this.dialect), ";");
    // Types first: dumps usually declare them before use, but hand-written files don't have to.
    for (const statement of statements) this.readType(statement);
    for (const statement of statements) this.readTable(statement);
    for (const statement of statements) this.readAlterOrIndex(statement);
    this.resolveForeignKeys();
    this.resolveChecks();
    if (this.schema.tables.length === 0) throw new Error("No CREATE TABLE statements found in the SQL schema");
    return this.schema;
  }

  private warn(message: string): void {
    this.schema.warnings.push(message);
  }

  /** Postgres folds unquoted identifiers to lowercase; emitted SQL quotes names, so it must match. */
  private ident(token: Token): string {
    return this.dialect === "postgres" && token.type === "word" ? token.value.toLowerCase() : token.value;
  }

  private readName(tokens: Token[], start: number): { path: string[]; name: string; next: number } {
    if (!tokens[start] || (tokens[start].type !== "word" && tokens[start].type !== "quoted")) {
      throw new Error(`Expected a name in the SQL schema, got "${tokens[start]?.value ?? "end of statement"}"`);
    }
    let path = [this.ident(tokens[start])];
    let next = start + 1;
    while (tokens[next]?.value === "." && tokens[next].type === "punct") {
      path.push(this.ident(tokens[next + 1]));
      next += 2;
    }
    if (path.length > 1 && DEFAULT_SCHEMAS.has(path[path.length - 2].toLowerCase())) path = path.slice(-1);
    return { path, name: path.join("."), next };
  }

  private readNameList(tokens: Token[], open: number): { names: string[]; next: number } {
    const close = matchParen(tokens, open);
    const names = splitTopLevel(tokens.slice(open + 1, close), ",").map((part) => this.ident(part[0]));
    return { names, next: close + 1 };
  }

  private readType(tokens: Token[]): void {
    if (tokens[0]?.upper !== "CREATE") return;
    if (tokens[1]?.upper === "TYPE") {
      const { name, next } = this.readName(tokens, 2);
      if (tokens[next]?.upper === "AS" && tokens[next + 1]?.upper === "ENUM") {
        const close = matchParen(tokens, next + 2);
        this.enums.set(name.toLowerCase(), tokens.slice(next + 3, close).filter((t) => t.type === "string").map((t) => t.value));
      }
    } else if (tokens[1]?.upper === "DOMAIN") {
      const { name, next } = this.readName(tokens, 2);
      const body = tokens.slice(tokens[next]?.upper === "AS" ? next + 1 : next);
      const typeEnd = body.findIndex((t) => COLUMN_CONSTRAINT_WORDS.has(t.upper));
      const domain: DomainDef = { type: typeEnd === -1 ? body : body.slice(0, typeEnd), checks: [], notNull: false };
      for (let i = 0; i < body.length; i++) {
        if (body[i].upper === "NOT" && body[i + 1]?.upper === "NULL") domain.notNull = true;
        if (body[i].upper === "CHECK") {
          const close = matchParen(body, i + 1);
          domain.checks.push(body.slice(i + 2, close));
          i = close;
        }
      }
      this.domains.set(name.toLowerCase(), domain);
    }
  }

  private readTable(tokens: Token[]): void {
    if (tokens[0]?.upper !== "CREATE") return;
    let i = 1;
    while (["GLOBAL", "LOCAL", "TEMP", "TEMPORARY", "UNLOGGED"].includes(tokens[i]?.upper)) i++;
    if (tokens[i]?.upper !== "TABLE") return;
    i++;
    if (tokens[i]?.upper === "IF") i += 3;
    const { path, name, next } = this.readName(tokens, i);
    if (tokens[next]?.upper === "PARTITION") return; // rows go through the parent table
    if (tokens[next]?.value !== "(" || tokens[next].type !== "punct") {
      this.warn(`${name}: CREATE TABLE without a column list isn't supported, skipped`);
      return;
    }
    if (findTable(this.schema, name)) return;

    const table: TableDef = { name, path, columns: [], primaryKey: [], uniques: [], foreignKeys: [], checks: [] };
    this.schema.tables.push(table);
    for (const item of splitTopLevel(tokens.slice(next + 1, matchParen(tokens, next)), ",")) {
      if (this.isTableConstraint(item)) this.readTableConstraint(table, item);
      else this.readColumn(table, item);
    }
  }

  private isTableConstraint(item: Token[]): boolean {
    const [first, second] = item;
    switch (first.upper) {
      case "CONSTRAINT":
      case "EXCLUDE":
      case "FULLTEXT":
      case "SPATIAL":
      case "LIKE":
        return true;
      case "PRIMARY":
      case "FOREIGN":
        return second?.upper === "KEY";
      case "CHECK":
        return second?.value === "(";
      case "UNIQUE":
        return second?.value === "(" || second?.upper === "KEY" || second?.upper === "INDEX" || item[2]?.value === "(";
      case "KEY":
      case "INDEX": {
        // `KEY idx (col)` is an index; `key VARCHAR(255)` is a column that happens to be called key.
        const open = item.findIndex((t) => t.value === "(" && t.type === "punct");
        return open !== -1 && open <= 2 && item[open + 1]?.type !== "number";
      }
      default:
        return false;
    }
  }

  private readTableConstraint(table: TableDef, item: Token[]): void {
    let i = 0;
    if (item[i].upper === "CONSTRAINT") {
      i++;
      if (!["PRIMARY", "UNIQUE", "FOREIGN", "CHECK"].includes(item[i]?.upper) || item[i + 1]?.upper === "CHECK") i++;
    }
    const open = item.findIndex((t, index) => index >= i && t.value === "(" && t.type === "punct");
    switch (item[i]?.upper) {
      case "PRIMARY":
        if (open !== -1) this.setPrimaryKey(table, this.readNameList(item, open).names);
        break;
      case "UNIQUE":
        if (open !== -1) table.uniques.push(this.readNameList(item, open).names);
        break;
      case "FOREIGN": {
        const { names, next } = this.readNameList(item, open);
        this.readReferences(table, names, item, next);
        break;
      }
      case "CHECK":
        this.pendingChecks.push({ table, tokens: item.slice(open + 1, matchParen(item, open)) });
        break;
      case "EXCLUDE":
      case "LIKE":
        this.warn(`${table.name}: ${item[i].upper} clause is ignored, generated rows may not satisfy it`);
        break;
    }
  }

  private setPrimaryKey(table: TableDef, names: string[]): void {
    table.primaryKey = names;
    for (const name of names) {
      const column = findColumn(table, name);
      if (column) column.nullable = false;
    }
  }

  /** `start` points at REFERENCES. Returns the index just past the referenced column list. */
  private readReferences(table: TableDef, columns: string[], tokens: Token[], start: number): number {
    const target = this.readName(tokens, start + 1);
    let next = target.next;
    let refColumns: string[] = [];
    if (tokens[next]?.value === "(") ({ names: refColumns, next } = this.readNameList(tokens, next));
    table.foreignKeys.push({ columns, refTable: target.name, refColumns });
    return next;
  }

  private readColumn(table: TableDef, item: Token[]): void {
    const name = this.ident(item[0]);
    let typeEnd = 1;
    while (typeEnd < item.length) {
      const token = item[typeEnd];
      if (token.value === "(" && token.type === "punct") typeEnd = matchParen(item, typeEnd) + 1;
      else if (typeEnd > 1 && token.upper === "CHARACTER" && item[typeEnd + 1]?.upper === "SET") break;
      else if (COLUMN_CONSTRAINT_WORDS.has(token.upper)) break;
      else typeEnd++;
    }
    const column: ColumnDef = { name, nullable: true, ...this.resolveType(table, name, item.slice(1, typeEnd)) };
    table.columns.push(column);

    let i = typeEnd;
    while (i < item.length) {
      switch (item[i].upper) {
        case "NOT":
          if (item[i + 1]?.upper === "NULL") column.nullable = false;
          i += 2;
          break;
        case "PRIMARY":
          this.setPrimaryKey(table, [name]);
          // SQLite's INTEGER PRIMARY KEY is an alias for the auto-assigned rowid.
          if (this.dialect === "sqlite" && column.rawType.toUpperCase() === "INTEGER") column.autoIncrement = true;
          i += 2;
          break;
        case "UNIQUE":
          table.uniques.push([name]);
          i += item[i + 1]?.upper === "KEY" ? 2 : 1;
          break;
        case "REFERENCES":
          i = this.readReferences(table, [name], item, i);
          break;
        case "CHECK": {
          const close = matchParen(item, i + 1);
          this.pendingChecks.push({ table, tokens: item.slice(i + 2, close) });
          i = close + 1;
          break;
        }
        case "DEFAULT":
          column.hasDefault = true;
          i++;
          if (item[i]?.upper === "NEXTVAL") column.autoIncrement = true;
          if (COLUMN_CONSTRAINT_WORDS.has(item[i]?.upper)) i++; // DEFAULT NULL
          while (i < item.length && !COLUMN_CONSTRAINT_WORDS.has(item[i].upper)) {
            i = item[i].value === "(" && item[i].type === "punct" ? matchParen(item, i) + 1 : i + 1;
          }
          break;
        case "AUTO_INCREMENT":
        case "AUTOINCREMENT":
          column.autoIncrement = true;
          i++;
          break;
        case "GENERATED":
          i = this.readGenerated(column, item, i);
          break;
        case "AS":
          if (item[i + 1]?.value === "(") column.computed = true;
          i++;
          break;
        case "CONSTRAINT":
        case "COMMENT":
        case "COLLATE":
          i += 2;
          break;
        default:
          i = item[i].value === "(" && item[i].type === "punct" ? matchParen(item, i) + 1 : i + 1;
      }
    }
  }

  private readGenerated(column: ColumnDef, item: Token[], start: number): number {
    const always = item[start + 1]?.upper === "ALWAYS";
    let i = start + 1;
    while (i < item.length && item[i].upper !== "AS") i++;
    if (item[i + 1]?.upper === "IDENTITY") {
      column.autoIncrement = true;
      column.nullable = false;
      if (always) column.identityAlways = true;
      return i + 2;
    }
    column.computed = true;
    return i + 1;
  }

  private resolveType(table: TableDef, columnName: string, tokens: Token[]): Omit<ColumnDef, "name" | "nullable"> & { nullable?: boolean } {
    const rawType = tokensToText(tokens).replace(/ \(/g, "(") || "ANY";
    if (tokens.length === 0) return { kind: "string", rawType };

    let base = tokens;
    let isArray = false;
    const bracket = tokens.findIndex((t) => t.value === "[" && t.type === "punct");
    if (bracket !== -1 || tokens[tokens.length - 1].upper === "ARRAY") {
      isArray = true;
      base = tokens.slice(0, bracket === -1 ? -1 : bracket);
    }
    const { name: typeName, next } = this.readName(base, 0);
    const typeKey = typeName.toLowerCase();

    const enumValues = this.enums.get(typeKey);
    if (enumValues) return { kind: "enum", rawType, isArray, enumValues };
    const domain = this.domains.get(typeKey);
    if (domain) {
      for (const check of domain.checks) this.pendingChecks.push({ table, tokens: check, valueColumn: columnName });
      return { ...this.resolveType(table, columnName, domain.type), rawType, ...(domain.notNull ? { nullable: false } : {}) };
    }

    const args = base[next]?.value === "(" ? base.slice(next + 1, matchParen(base, next)) : base.slice(next).some((t) => t.value === "(") ? this.trailingArgs(base) : [];
    const numbers = args.filter((t) => t.type === "number").map((t) => Number(t.value));
    const upper = typeName.toUpperCase();
    const modifiers = new Set(base.map((t) => t.upper));
    const kind = KIND_BY_TYPE[upper] ?? (this.dialect === "sqlite" ? sqliteAffinity(upper) : "unknown");
    const column: Omit<ColumnDef, "name" | "nullable"> = { kind, rawType, ...(isArray ? { isArray } : {}) };

    if (kind === "enum") column.enumValues = args.filter((t) => t.type === "string").map((t) => t.value);
    if (/SERIAL/.test(upper)) column.autoIncrement = true;
    if (kind === "string" && numbers.length > 0) column.maxLength = numbers[0];
    else if (upper === "CHAR" || upper === "CHARACTER" || upper === "NCHAR") column.maxLength = modifiers.has("VARYING") ? undefined : 1;
    if ((kind === "binary" || kind === "vector") && numbers.length > 0) column.maxLength = numbers[0];
    if (kind === "decimal" && numbers.length > 0) {
      column.precision = numbers[0];
      column.scale = numbers[1] ?? 0;
    }
    if (upper === "TINYINT" && numbers[0] === 1) column.kind = "boolean";
    if (upper === "BIT" && (numbers[0] ?? 1) === 1 && this.dialect === "mysql") column.kind = "boolean";
    if (column.kind === "integer" && this.dialect !== "sqlite" && INTEGER_RANGES[upper]) {
      const [low, high] = INTEGER_RANGES[upper];
      column.min = modifiers.has("UNSIGNED") ? 0 : low;
      column.max = modifiers.has("UNSIGNED") ? high * 2 + 1 : high;
    }
    return column;
  }

  /** `character varying(255)`: the length follows the second word. */
  private trailingArgs(tokens: Token[]): Token[] {
    const open = tokens.findIndex((t) => t.value === "(" && t.type === "punct");
    return tokens.slice(open + 1, matchParen(tokens, open));
  }

  private readAlterOrIndex(tokens: Token[]): void {
    if (tokens[0]?.upper === "CREATE" && tokens[1]?.upper === "UNIQUE" && tokens[2]?.upper === "INDEX") {
      this.readUniqueIndex(tokens);
      return;
    }
    if (tokens[0]?.upper !== "ALTER" || tokens[1]?.upper !== "TABLE") return;
    let i = 2;
    if (tokens[i]?.upper === "IF") i += 2;
    if (tokens[i]?.upper === "ONLY") i++;
    const { name, next } = this.readName(tokens, i);
    const table = findTable(this.schema, name);
    if (!table) return;
    for (const action of splitTopLevel(tokens.slice(next), ",")) this.readAlterAction(table, action);
  }

  private readAlterAction(table: TableDef, action: Token[]): void {
    if (action[0].upper === "ADD") {
      let rest = action.slice(1);
      if (rest[0]?.upper === "COLUMN") {
        rest = rest.slice(rest[1]?.upper === "IF" ? 4 : 1);
        this.readColumn(table, rest);
      } else if (rest.length > 0 && this.isTableConstraint(rest)) this.readTableConstraint(table, rest);
      else if (rest.length > 1) this.readColumn(table, rest);
    } else if (action[0].upper === "ALTER") {
      const at = action[1]?.upper === "COLUMN" ? 2 : 1;
      const column = action[at] && findColumn(table, this.ident(action[at]));
      if (!column) return;
      const words = action.slice(at + 1).map((t) => t.upper);
      if (words[0] === "SET" && words[1] === "DEFAULT") {
        column.hasDefault = true;
        if (words[2] === "NEXTVAL") column.autoIncrement = true;
      } else if (words[0] === "SET" && words[1] === "NOT") column.nullable = false;
      else if (words[0] === "ADD" && words[1] === "GENERATED") this.readGenerated(column, action, at + 2);
    }
  }

  private readUniqueIndex(tokens: Token[]): void {
    const on = tokens.findIndex((t) => t.upper === "ON");
    if (on === -1) return;
    const start = tokens[on + 1]?.upper === "ONLY" ? on + 2 : on + 1;
    const { name, next } = this.readName(tokens, start);
    const table = findTable(this.schema, name);
    const open = tokens.findIndex((t, index) => index >= next && t.value === "(" && t.type === "punct");
    if (!table || open === -1) return;
    const parts = splitTopLevel(tokens.slice(open + 1, matchParen(tokens, open)), ",");
    // For lower(email), a unique email under generated lowercase data is the closest usable constraint.
    const columns = parts.map((part) => part.map((t) => findColumn(table, this.ident(t))?.name).find((c) => c !== undefined));
    if (columns.every((c): c is string => c !== undefined)) table.uniques.push(columns);
  }

  private resolveForeignKeys(): void {
    for (const table of this.schema.tables) {
      table.foreignKeys = table.foreignKeys.filter((fk) => {
        const target = findTable(this.schema, fk.refTable);
        if (!target) {
          this.warn(`${table.name}(${fk.columns.join(", ")}) references ${fk.refTable}, which isn't in this schema; treated as a plain column`);
          return false;
        }
        fk.refTable = target.name;
        if (fk.refColumns.length === 0) fk.refColumns = target.primaryKey;
        fk.columns = fk.columns.map((c) => this.requireColumn(table, c));
        fk.refColumns = fk.refColumns.map((c) => this.requireColumn(target, c));
        if (fk.columns.length !== fk.refColumns.length) {
          throw new Error(`Foreign key ${table.name}(${fk.columns.join(", ")}) doesn't match ${target.name}(${fk.refColumns.join(", ")})`);
        }
        return true;
      });
      table.primaryKey = table.primaryKey.map((c) => this.requireColumn(table, c));
      table.uniques = table.uniques.map((set) => set.map((c) => this.requireColumn(table, c)));
    }
  }

  private requireColumn(table: TableDef, name: string): string {
    const column = findColumn(table, name);
    if (!column) throw new Error(`Column "${name}" is used in a constraint on ${table.name} but isn't declared there`);
    return column.name;
  }

  private resolveChecks(): void {
    for (const { table, tokens, valueColumn } of this.pendingChecks) {
      const source = tokensToText(tokens);
      const expr: Expr | null = parseCheck(tokens, (name) =>
        valueColumn && name.toUpperCase() === "VALUE" ? valueColumn : (findColumn(table, name)?.name ?? null)
      );
      table.checks.push({ source, expr });
      if (!expr) this.warn(`${table.name}: CHECK (${source}) uses unsupported syntax, generated rows may not satisfy it`);
    }
  }
}

/** SQLite accepts any type name and picks an affinity by substring (sqlite.org/datatype3.html). */
function sqliteAffinity(type: string): ColumnKind {
  if (type.includes("INT")) return "integer";
  if (/CHAR|CLOB|TEXT/.test(type)) return "string";
  if (type.includes("BLOB")) return "binary";
  if (/REAL|FLOA|DOUB/.test(type)) return "float";
  return "string";
}
