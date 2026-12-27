import type { GeneratedDatabase, GeneratedTable } from "./generate.js";
import { uniqueSets, type ColumnDef, type Dialect, type ForeignKeyDef, type Row, type TableDef } from "./types.js";

export interface SqlOptions {
  dialect?: Dialect;
  /** Also emit CREATE TABLE statements (types, keys and enums; not other CHECKs or defaults). */
  ddl?: boolean;
  /** Rows per INSERT statement (default 500). */
  batchSize?: number;
}

/** Yields SQL in chunks, so large outputs never have to exist as one string. */
export function* sqlChunks(database: GeneratedDatabase, options: SqlOptions = {}): Generator<string> {
  const dialect = options.dialect ?? database.schema.dialect;
  const batchSize = options.batchSize ?? 500;
  yield `-- eco-faker: seed ${database.seed}, ${dialect}\n`;
  if (dialect === "mysql") yield "SET NAMES utf8mb4;\nSET time_zone = '+00:00';\n";
  if (options.ddl) for (const table of database.tables) yield createTable(table, database, dialect);
  yield dialect === "mysql" ? "START TRANSACTION;\n" : "BEGIN;\n";

  const materialize = createMaterializer(database);
  for (const generated of database.tables) {
    const { table, columns, rows, deferred } = generated;
    if (rows.length === 0) continue;
    const late = new Set(deferred.filter((fk) => canUpdateLater(table, fk)).flatMap((fk) => fk.columns.filter((c) => isNullable(table, c))));
    const name = quotePath(table.path, dialect);
    const overriding = dialect === "postgres" && columns.some((c) => c.identityAlways) ? " OVERRIDING SYSTEM VALUE" : "";
    const head = `INSERT INTO ${name} (${columns.map((c) => quote(c.name, dialect)).join(", ")})${overriding} VALUES\n`;
    for (let start = 0; start < rows.length; start += batchSize) {
      const lines = rows.slice(start, start + batchSize).map((row, i) => {
        const values = materialize(generated, row, start + i);
        return `(${columns.map((c) => (late.has(c.name) ? "NULL" : literal(values[c.name], c, dialect))).join(", ")})`;
      });
      yield `${head}${lines.join(",\n")};\n`;
    }
  }
  for (const { table, columns, rows, deferred } of database.tables) {
    for (const fk of deferred.filter((f) => canUpdateLater(table, f))) yield* updates(table, columns, rows, fk, dialect);
  }
  if (dialect === "postgres") for (const generated of database.tables) yield* sequenceResets(generated);
  yield "COMMIT;\n";
  if (options.ddl && dialect !== "sqlite") for (const { table } of database.tables) yield* addForeignKeys(table, dialect);
}

function isNullable(table: TableDef, name: string): boolean {
  return table.columns.some((c) => c.name === name && c.nullable) && !table.primaryKey.includes(name);
}

function canUpdateLater(table: TableDef, fk: ForeignKeyDef): boolean {
  return table.primaryKey.length > 0 && fk.columns.some((c) => isNullable(table, c));
}

function* updates(table: TableDef, columns: ColumnDef[], rows: Row[], fk: ForeignKeyDef, dialect: Dialect): Generator<string> {
  const column = (name: string): ColumnDef => columns.find((c) => c.name === name)!;
  const assign = (name: string, row: Row): string => `${quote(name, dialect)} = ${literal(row[name], column(name), dialect)}`;
  const targets = fk.columns.filter((c) => isNullable(table, c));
  for (const row of rows) {
    if (targets.every((c) => row[c] === null)) continue;
    const where = table.primaryKey.map((c) => assign(c, row)).join(" AND ");
    yield `UPDATE ${quotePath(table.path, dialect)} SET ${targets.map((c) => assign(c, row)).join(", ")} WHERE ${where};\n`;
  }
}

/** Explicit ids don't advance a Postgres sequence, so the app's next insert would collide without this. */
function* sequenceResets({ table, rows }: GeneratedTable): Generator<string> {
  for (const column of table.columns) {
    if (!column.autoIncrement || rows.length === 0) continue;
    const highest = rows.reduce((max, row) => Math.max(max, Number(row[column.name] ?? 0)), 1);
    const path = sqlString(quotePath(table.path, "postgres"), "postgres");
    yield `SELECT setval(pg_get_serial_sequence(${path}, ${sqlString(column.name, "postgres")}), ${highest});\n`;
  }
}

export function quote(name: string, dialect: Dialect): string {
  return dialect === "mysql" ? `\`${name.replace(/`/g, "``")}\`` : `"${name.replace(/"/g, '""')}"`;
}

function quotePath(path: string[], dialect: Dialect): string {
  return path.map((part) => quote(part, dialect)).join(".");
}

function sqlString(text: string, dialect: Dialect): string {
  const escaped = text.replace(/'/g, "''");
  return `'${dialect === "mysql" ? escaped.replace(/\\/g, "\\\\") : escaped}'`;
}

export function literal(value: unknown, column: ColumnDef, dialect: Dialect): string {
  if (value === null || value === undefined) return "NULL";
  if (column.isArray && Array.isArray(value)) {
    return sqlString(dialect === "postgres" ? postgresArray(value) : JSON.stringify(value), dialect);
  }
  if (column.kind === "json" || typeof value === "object") return sqlString(JSON.stringify(value), dialect);
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return dialect === "sqlite" ? (value ? "1" : "0") : value ? "TRUE" : "FALSE";
  const text = String(value);
  if (column.kind === "binary") return dialect === "postgres" ? `'\\x${text}'` : `X'${text}'`;
  // MySQL and SQLite have no ISO "T...Z" form; this is what their own CURRENT_TIMESTAMP looks like.
  if (column.kind === "timestamp" && dialect !== "postgres") return `'${text.slice(0, 19).replace("T", " ")}'`;
  if (column.kind === "time") return `'${text.replace("Z", "")}'`;
  return sqlString(text, dialect);
}

function postgresArray(values: unknown[]): string {
  const items = values.map((v) =>
    v === null ? "NULL" : typeof v === "number" || typeof v === "boolean" ? String(v) : `"${(typeof v === "object" ? JSON.stringify(v) : String(v)).replace(/["\\]/g, "\\$&")}"`
  );
  return `{${items.join(",")}}`;
}

// --- DDL -------------------------------------------------------------------

function createTable({ table }: GeneratedTable, database: GeneratedDatabase, dialect: Dialect): string {
  const lines = table.columns.filter((c) => !c.computed).map((column) => {
    const isSoleKey = table.primaryKey.length === 1 && table.primaryKey[0] === column.name;
    const isSerial = column.autoIncrement && isSoleKey && column.kind === "integer";
    if (isSerial && dialect === "sqlite") return `${quote(column.name, dialect)} INTEGER PRIMARY KEY`;
    const parts = [quote(column.name, dialect), columnType(table, column, database, dialect)];
    if (!column.nullable && !column.optional) parts.push("NOT NULL");
    if (isSerial) parts.push(dialect === "mysql" ? "AUTO_INCREMENT" : "GENERATED BY DEFAULT AS IDENTITY");
    if (column.enumValues && !column.isArray && !(dialect === "mysql" && isStringEnum(column))) {
      parts.push(`CHECK (${quote(column.name, dialect)} IN (${column.enumValues.map((v) => literal(v, { ...column, kind: "string" }, dialect)).join(", ")}))`);
    }
    return parts.join(" ");
  });
  const names = (columns: string[]): string => columns.map((c) => quote(c, dialect)).join(", ");
  const [rowId] = table.columns.filter((c) => c.autoIncrement && c.kind === "integer" && table.primaryKey.length === 1 && table.primaryKey[0] === c.name);
  if (table.primaryKey.length > 0 && !(rowId && dialect === "sqlite")) lines.push(`PRIMARY KEY (${names(table.primaryKey)})`);
  for (const set of uniqueSets(table)) if (set !== table.primaryKey) lines.push(`UNIQUE (${names(set)})`);
  if (dialect === "sqlite") for (const fk of table.foreignKeys) lines.push(foreignKeyClause(fk, database, dialect));
  const schemaName = table.path.slice(0, -1);
  const prefix = schemaName.length > 0 && dialect !== "sqlite" ? `CREATE SCHEMA IF NOT EXISTS ${quotePath(schemaName, dialect)};\n` : "";
  return `${prefix}CREATE TABLE ${quotePath(table.path, dialect)} (\n  ${lines.join(",\n  ")}\n);\n`;
}

function foreignKeyClause(fk: ForeignKeyDef, database: GeneratedDatabase | null, dialect: Dialect): string {
  const path = database?.tables.find((t) => t.table.name === fk.refTable)?.table.path ?? fk.refTable.split(".");
  const names = (columns: string[]): string => columns.map((c) => quote(c, dialect)).join(", ");
  return `FOREIGN KEY (${names(fk.columns)}) REFERENCES ${quotePath(path, dialect)} (${names(fk.refColumns)})`;
}

/** Added after the data, which is faster and lets tables reference each other in cycles. */
function* addForeignKeys(table: TableDef, dialect: Dialect): Generator<string> {
  for (const fk of table.foreignKeys) yield `ALTER TABLE ${quotePath(table.path, dialect)} ADD ${foreignKeyClause(fk, null, dialect)};\n`;
}

const isStringEnum = (column: ColumnDef): boolean => column.enumValues!.every((v) => typeof v === "string");

function columnType(table: TableDef, column: ColumnDef, database: GeneratedDatabase, dialect: Dialect, depth = 0): string {
  // A foreign key must have exactly its parent's type; MySQL rejects even INT against BIGINT.
  const fk = table.foreignKeys.find((f) => f.columns.includes(column.name));
  const parent = fk && database.tables.find((t) => t.table.name === fk.refTable)?.table;
  const target = parent?.columns.find((c) => c.name === fk!.refColumns[fk!.columns.indexOf(column.name)]);
  if (parent && target && target !== column && depth < 10) {
    return columnType(parent, target, database, dialect, depth + 1);
  }
  if (column.isArray) return dialect === "postgres" ? `${scalarType(table, column, database, dialect)}[]` : dialect === "mysql" ? "JSON" : "TEXT";
  return scalarType(table, column, database, dialect);
}

function scalarType(table: TableDef, column: ColumnDef, database: GeneratedDatabase, dialect: Dialect): string {
  const pick = (postgres: string, mysql: string, sqlite: string): string => ({ postgres, mysql, sqlite })[dialect];
  // MySQL can't index TEXT without a prefix length, so anything used in a key becomes VARCHAR.
  const isKey =
    uniqueSets(table).some((set) => set.includes(column.name)) ||
    database.tables.some((t) => t.table.foreignKeys.some((f) => f.refTable === table.name && f.refColumns.includes(column.name)));
  const text = column.maxLength !== undefined ? pick(`VARCHAR(${column.maxLength})`, column.maxLength > 16_000 ? "TEXT" : `VARCHAR(${column.maxLength})`, "TEXT") : pick("TEXT", isKey ? "VARCHAR(255)" : "TEXT", "TEXT");
  if (column.enumValues) {
    if (isStringEnum(column)) return dialect === "mysql" ? `ENUM(${column.enumValues.map((v) => sqlString(String(v), dialect)).join(", ")})` : text;
    if (column.enumValues.every((v) => typeof v === "boolean")) return pick("BOOLEAN", "BOOLEAN", "INTEGER");
    return column.enumValues.every((v) => Number.isInteger(v)) ? "INTEGER" : "NUMERIC(20, 6)";
  }
  switch (column.kind) {
    case "integer":
      return dialect !== "sqlite" && column.max !== undefined && column.max <= 2_147_483_647 && (column.min ?? 0) >= -2_147_483_648 ? pick("INTEGER", "INT", "INTEGER") : pick("BIGINT", "BIGINT", "INTEGER");
    case "decimal":
      return column.precision !== undefined ? `NUMERIC(${column.precision}, ${column.scale ?? 0})` : pick("NUMERIC", "NUMERIC(20, 6)", "NUMERIC");
    case "float":
      return pick("DOUBLE PRECISION", "DOUBLE", "REAL");
    case "boolean":
      return pick("BOOLEAN", "BOOLEAN", "INTEGER");
    case "uuid":
      return pick("UUID", "CHAR(36)", "TEXT");
    case "date":
      return pick("DATE", "DATE", "TEXT");
    case "time":
      return pick("TIME", "TIME", "TEXT");
    case "timestamp":
      return pick("TIMESTAMPTZ", "DATETIME", "TEXT");
    case "json":
      return pick("JSONB", "JSON", "TEXT");
    case "binary":
      return pick("BYTEA", `VARBINARY(${column.maxLength ?? 255})`, "BLOB");
    case "interval":
      return pick("INTERVAL", "VARCHAR(64)", "TEXT");
    case "inet":
      return pick("INET", "VARCHAR(45)", "TEXT");
    case "vector":
      return pick(`VECTOR(${column.maxLength ?? 3})`, "TEXT", "TEXT");
    default:
      return text;
  }
}

// --- JSON and CSV ----------------------------------------------------------

type Materialize = (table: GeneratedTable, row: Row, index: number) => Row;

/** Fills in JSON Schema properties that hold whole entities with the real generated rows. */
function createMaterializer(database: GeneratedDatabase): Materialize {
  const byName = new Map(database.tables.map((t) => [t.table.name, t]));
  const indexes = new Map<string, Map<unknown, number[]>>();

  const indexBy = (generated: GeneratedTable, column: string): Map<unknown, number[]> => {
    const cacheKey = `${generated.table.name}\0${column}`;
    let index = indexes.get(cacheKey);
    if (!index) {
      index = new Map();
      for (const [i, row] of generated.rows.entries()) {
        const bucket = index.get(row[column]);
        if (bucket) bucket.push(i);
        else index.set(row[column], [i]);
      }
      indexes.set(cacheKey, index);
    }
    return index;
  };

  const childrenOf = (parent: GeneratedTable, child: GeneratedTable, row: Row): number[] | null => {
    const fk = child.table.foreignKeys.find((f) => f.refTable === parent.table.name && f.columns.length === 1);
    if (!fk) return null;
    return indexBy(child, fk.columns[0]).get(row[fk.refColumns[0]]) ?? [];
  };

  const build = (generated: GeneratedTable, row: Row, index: number, path: string[]): Row => {
    const embeds = generated.columns.filter((c) => c.embed);
    if (embeds.length === 0 && !generated.columns.some((c) => c.optional)) return row;
    const out: Row = {};
    for (const column of generated.columns) {
      const value = column.embed ? embedded(generated, column, row, index, path) : row[column.name];
      if ((value === null || value === undefined) && column.optional) continue;
      out[column.name] = value ?? null;
    }
    return out;
  };

  const embedded = (owner: GeneratedTable, column: ColumnDef, row: Row, index: number, path: string[]): unknown => {
    const target = byName.get(column.embed!.table);
    const isLoop = path.includes(column.embed!.table);
    if (!target || target.rows.length === 0 || isLoop) return column.embed!.many ? [] : null;
    const at = (i: number): Row => build(target, target.rows[i], i, [...path, target.table.name]);
    if (column.embed!.many) {
      const min = (column.jsonSchema?.minItems as number | undefined) ?? 1;
      const own = childrenOf(owner, target, row) ?? Array.from({ length: Math.max(min, 1 + (index % 3)) }, (_, k) => (index * 7 + k) % target.rows.length);
      return own.slice(0, (column.jsonSchema?.maxItems as number | undefined) ?? undefined).map(at);
    }
    // If the row also stores this entity's id, embed that same entity.
    const words = column.name.toLowerCase();
    const fk = owner.table.foreignKeys.find((f) => f.refTable === target.table.name && f.columns[0].toLowerCase().replace(/_?id$/, "") === words);
    if (fk) {
      const match = indexBy(target, fk.refColumns[0]).get(row[fk.columns[0]]);
      return match ? at(match[0]) : null;
    }
    return at((index * 7) % target.rows.length);
  };

  return (generated, row, index) => build(generated, row, index, [generated.table.name]);
}

/** `{ "users": [...], "orders": [...] }` with one row per line. */
export function* jsonChunks(database: GeneratedDatabase): Generator<string> {
  const materialize = createMaterializer(database);
  yield "{";
  for (const [t, generated] of database.tables.entries()) {
    yield `${t === 0 ? "" : ","}\n  ${JSON.stringify(generated.table.name)}: [`;
    for (const [i, row] of generated.rows.entries()) yield `${i === 0 ? "" : ","}\n    ${JSON.stringify(materialize(generated, row, i))}`;
    yield generated.rows.length > 0 ? "\n  ]" : "]";
  }
  yield "\n}\n";
}

/** One `{ "table": ..., "row": {...} }` object per line, parents first. */
export function* ndjsonChunks(database: GeneratedDatabase): Generator<string> {
  const materialize = createMaterializer(database);
  for (const generated of database.tables) {
    for (const [i, row] of generated.rows.entries()) yield `${JSON.stringify({ table: generated.table.name, row: materialize(generated, row, i) })}\n`;
  }
}

/** One CSV file's content for a table. NULL is an empty field, which is COPY's CSV default. */
export function* csvChunks(database: GeneratedDatabase, generated: GeneratedTable): Generator<string> {
  const materialize = createMaterializer(database);
  yield `${generated.columns.map((c) => csvField(c.name)).join(",")}\n`;
  for (const [i, row] of generated.rows.entries()) {
    const values = materialize(generated, row, i);
    yield `${generated.columns.map((c) => csvValue(values[c.name], c, database.schema.dialect)).join(",")}\n`;
  }
}

function csvValue(value: unknown, column: ColumnDef, dialect: Dialect): string {
  if (value === null || value === undefined) return "";
  if (column.isArray && dialect === "postgres") return csvField(postgresArray(value as unknown[]));
  if (typeof value === "object") return csvField(JSON.stringify(value));
  return csvField(column.kind === "binary" && dialect === "postgres" ? `\\x${String(value)}` : String(value));
}

function csvField(text: string): string {
  return text === "" || /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The whole dataset as plain objects, for fixtures. */
export function toObject(database: GeneratedDatabase): Record<string, Row[]> {
  const materialize = createMaterializer(database);
  return Object.fromEntries(database.tables.map((t) => [t.table.name, t.rows.map((row, i) => materialize(t, row, i))]));
}
