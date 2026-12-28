import { passesCheck } from "./check-expr.js";
import type { GeneratedDatabase } from "./generate.js";
import { uniqueSets, type Row } from "./types.js";

export interface Violation {
  table: string;
  constraint: string;
  count: number;
}

const keyOf = (row: Row, columns: string[]): string | null =>
  columns.some((c) => row[c] === null || row[c] === undefined) ? null : JSON.stringify(columns.map((c) => row[c]));

/** Re-checks finished data against every constraint the schema declares, independently of how it was generated. */
export function verifyDatabase(database: GeneratedDatabase): Violation[] {
  const violations: Violation[] = [];
  const rowsOf = new Map(database.tables.map((t) => [t.table.name, t.rows]));

  for (const { table, columns, rows } of database.tables) {
    const report = (constraint: string, isBroken: (row: Row) => boolean): void => {
      const count = rows.filter(isBroken).length;
      if (count > 0) violations.push({ table: table.name, constraint, count });
    };

    for (const column of columns) {
      const { name } = column;
      if (!column.nullable && !column.optional && !column.embed) report(`${name} NOT NULL`, (row) => row[name] === null || row[name] === undefined);
      if (column.maxLength !== undefined && column.kind === "string" && !column.isArray) {
        report(`${name} longer than ${column.maxLength}`, (row) => typeof row[name] === "string" && [...(row[name] as string)].length > column.maxLength!);
      }
      if (column.enumValues) {
        const allowed = new Set<unknown>(column.enumValues);
        report(`${name} enum`, (row) => [row[name] ?? []].flat().some((v) => !allowed.has(v)));
      }
    }
    for (const set of uniqueSets(table)) {
      const seen = new Set<string>();
      report(`UNIQUE (${set.join(", ")})`, (row) => {
        const key = keyOf(row, set);
        if (key === null) return false;
        const isDuplicate = seen.has(key);
        seen.add(key);
        return isDuplicate;
      });
    }
    for (const fk of table.foreignKeys) {
      const parents = new Set((rowsOf.get(fk.refTable) ?? []).map((row) => keyOf(row, fk.refColumns)));
      report(`FOREIGN KEY (${fk.columns.join(", ")}) -> ${fk.refTable}`, (row) => {
        const key = keyOf(row, fk.columns);
        return key !== null && !parents.has(key);
      });
    }
    for (const check of table.checks) if (check.expr) report(`CHECK (${check.source})`, (row) => !passesCheck(check.expr!, row));
  }
  return violations;
}
