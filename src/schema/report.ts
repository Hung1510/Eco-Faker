import type { ColumnDef, DatabaseSchema, TableDef } from "./types.js";
import { planTables } from "./plan.js";

export function formatSchemaReport(schema: DatabaseSchema): string {
  const { plans, warnings } = planTables(schema);
  const links = schema.tables.reduce((n, t) => n + t.foreignKeys.length, 0);
  const lines = [`${schema.tables.length} tables, ${links} foreign keys (${schema.source === "sql" ? schema.dialect : schema.source})`, ""];
  for (const table of schema.tables) {
    lines.push(table.name);
    const width = Math.max(...table.columns.map((c) => c.name.length));
    for (const column of table.columns) lines.push(`  ${column.name.padEnd(width)}  ${describeColumn(table, column)}`);
    for (const set of table.uniques.filter((s) => s.length > 1)) lines.push(`  unique (${set.join(", ")})`);
    for (const check of table.checks) lines.push(`  check  (${check.source})`);
    lines.push("");
  }
  lines.push(`Load order: ${plans.map((p) => p.table.name).join(" -> ")}`);
  for (const { table, deferred } of plans) {
    for (const fk of deferred) lines.push(`  ${table.name}(${fk.columns.join(", ")}) -> ${fk.refTable} is part of a cycle, set after both tables are loaded`);
  }
  const all = [...schema.warnings, ...warnings];
  if (all.length > 0) lines.push("", "Warnings:", ...all.map((w) => `  - ${w}`));
  return lines.join("\n");
}

function describeColumn(table: TableDef, column: ColumnDef): string {
  const tags = [column.rawType];
  if (table.primaryKey.includes(column.name)) tags.push("pk");
  if (table.uniques.some((s) => s.length === 1 && s[0] === column.name)) tags.push("unique");
  if (column.nullable) tags.push("null");
  if (column.optional) tags.push("optional");
  if (column.computed) tags.push("computed");
  if (column.enumValues) tags.push(`[${column.enumValues.join(" | ")}]`);
  if (column.embed) tags.push(`embeds ${column.embed.table}`);
  for (const fk of table.foreignKeys) {
    const at = fk.columns.indexOf(column.name);
    if (at !== -1) tags.push(`-> ${fk.refTable}.${fk.refColumns[at]}`);
  }
  return tags.join("  ");
}

export function toMermaid(schema: DatabaseSchema): string {
  const id = (name: string): string => name.replace(/\W/g, "_");
  const lines = ["erDiagram"];
  for (const table of schema.tables) {
    lines.push(`  ${id(table.name)} {`);
    for (const column of table.columns) {
      const keys = [table.primaryKey.includes(column.name) && "PK", table.foreignKeys.some((fk) => fk.columns.includes(column.name)) && "FK"].filter(Boolean);
      lines.push(`    ${column.kind} ${id(column.name)}${keys.length > 0 ? ` ${keys.join(", ")}` : ""}`);
    }
    lines.push("  }");
  }
  for (const table of schema.tables) {
    for (const fk of table.foreignKeys) {
      const optional = fk.columns.some((c) => table.columns.find((col) => col.name === c)!.nullable);
      const isOneToOne = [table.primaryKey, ...table.uniques].some((set) => set.length > 0 && set.every((c) => fk.columns.includes(c)));
      lines.push(`  ${id(fk.refTable)} ${optional ? "|o" : "||"}--${isOneToOne ? "o|" : "o{"} ${id(table.name)} : "${fk.columns.join(", ")}"`);
    }
  }
  return `${lines.join("\n")}\n`;
}
