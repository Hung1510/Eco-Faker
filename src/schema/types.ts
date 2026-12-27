import type { Expr } from "./check-expr.js";

export const DIALECTS = ["postgres", "mysql", "sqlite"] as const;
export type Dialect = (typeof DIALECTS)[number];

export type ColumnKind =
  | "integer"
  | "decimal"
  | "float"
  | "boolean"
  | "string"
  | "uuid"
  | "date"
  | "time"
  | "timestamp"
  | "interval"
  | "json"
  | "binary"
  | "enum"
  | "inet"
  | "vector"
  | "unknown";

export interface ColumnDef {
  name: string;
  kind: ColumnKind;
  /** The type exactly as the source declared it, for display and error messages. */
  rawType: string;
  nullable: boolean;
  /** JSON Schema only: the property may be left out entirely (as opposed to being null). */
  optional?: boolean;
  isArray?: boolean;
  hasDefault?: boolean;
  autoIncrement?: boolean;
  /** GENERATED ALWAYS AS IDENTITY: Postgres rejects explicit ids without OVERRIDING SYSTEM VALUE. */
  identityAlways?: boolean;
  /** Computed column (GENERATED ALWAYS AS (expr)): never written. */
  computed?: boolean;
  minLength?: number;
  maxLength?: number;
  precision?: number;
  scale?: number;
  min?: number;
  max?: number;
  multipleOf?: number;
  enumValues?: (string | number | boolean)[];
  /** JSON Schema string format, e.g. "email" or "uri". */
  format?: string;
  pattern?: string;
  /** JSON Schema only: the subschema to build a nested value from. */
  jsonSchema?: Record<string, unknown>;
  /** JSON Schema only: this property holds whole rows of another entity. */
  embed?: { table: string; many: boolean };
}

export interface ForeignKeyDef {
  columns: string[];
  refTable: string;
  refColumns: string[];
}

export interface CheckDef {
  source: string;
  /** Null when the expression uses syntax the evaluator doesn't support. */
  expr: Expr | null;
}

export interface TableDef {
  /** Schema-qualified only outside the default schema (`users`, but `billing.invoices`). */
  name: string;
  path: string[];
  columns: ColumnDef[];
  primaryKey: string[];
  uniques: string[][];
  foreignKeys: ForeignKeyDef[];
  checks: CheckDef[];
}

export interface DatabaseSchema {
  source: "sql" | "json-schema" | "openapi";
  dialect: Dialect;
  tables: TableDef[];
  warnings: string[];
  /** JSON Schema only: the whole document, for resolving nested $refs. */
  document?: Record<string, unknown>;
}

export type Row = Record<string, unknown>;

export function findTable(schema: DatabaseSchema, name: string): TableDef | undefined {
  return schema.tables.find((t) => t.name === name) ?? schema.tables.find((t) => t.name.toLowerCase() === name.toLowerCase());
}

export function findColumn(table: TableDef, name: string): ColumnDef | undefined {
  return table.columns.find((c) => c.name === name) ?? table.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
}

/** Every column set that must be unique, primary key first. */
export function uniqueSets(table: TableDef): string[][] {
  const seen = new Set<string>();
  return [table.primaryKey, ...table.uniques].filter((set) => {
    const key = [...set].sort().join("\0");
    if (set.length === 0 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
