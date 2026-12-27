import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import { load as loadYaml } from "js-yaml";
import { csvChunks, jsonChunks, ndjsonChunks, sqlChunks } from "./emit.js";
import { generateFromSchema, type ColumnRule } from "./generate.js";
import { loadSchema } from "./load.js";
import { formatSchemaReport, toMermaid } from "./report.js";
import { DIALECTS, type Dialect } from "./types.js";
import { verifyDatabase } from "./verify.js";

const FLUSH_AT = 1 << 20;

export function parseDialect(value: string | undefined, flag: string): Dialect | undefined {
  if (value === undefined) return undefined;
  if (!(DIALECTS as readonly string[]).includes(value)) throw new Error(`${flag}: unknown dialect "${value}". Use ${DIALECTS.join(", ")}.`);
  return value as Dialect;
}

/** Writes chunks to a file, or to stdout for "-", without joining them in memory. */
export async function writeChunks(target: string, chunks: Iterable<string>): Promise<void> {
  if (target === "-") {
    let buffer = "";
    const flush = async (): Promise<void> => {
      if (!process.stdout.write(buffer)) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
      buffer = "";
    };
    for (const chunk of chunks) {
      buffer += chunk;
      if (buffer.length >= FLUSH_AT) await flush();
    }
    if (buffer) await flush();
    return;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  const fd = openSync(target, "w");
  try {
    let buffer = "";
    for (const chunk of chunks) {
      buffer += chunk;
      if (buffer.length >= FLUSH_AT) {
        writeSync(fd, buffer);
        buffer = "";
      }
    }
    writeSync(fd, buffer);
  } finally {
    closeSync(fd);
  }
}

export async function runInspect(source: string, opts: { dialect?: string; format: string; output?: string }): Promise<void> {
  const schema = await loadSchema(source, { dialect: parseDialect(opts.dialect, "--dialect") });
  let text: string;
  if (opts.format === "text") text = `${formatSchemaReport(schema)}\n`;
  else if (opts.format === "mermaid") text = toMermaid(schema);
  else if (opts.format === "json") {
    const { document: _document, ...rest } = schema;
    text = `${JSON.stringify(rest, null, 2)}\n`;
  } else throw new Error(`Unsupported format "${opts.format}". Use text, json or mermaid.`);
  await writeChunks(opts.output ? path.resolve(process.cwd(), opts.output) : "-", [text]);
}

function parseTableRows(value: string | undefined): Record<string, number> | undefined {
  if (value === undefined) return undefined;
  return Object.fromEntries(
    value.split(",").map((entry) => {
      const match = /^\s*(.+?)\s*=\s*(\d+)\s*$/.exec(entry);
      if (!match) throw new Error(`--table-rows: expected table=count, got "${entry}"`);
      return [match[1], Number(match[2])];
    })
  );
}

/** `generate --schema`: fills the user's own schema instead of the built-in store. */
export async function runSchemaGenerate(opts: Record<string, unknown>): Promise<void> {
  const started = performance.now();
  const format = opts.format as string;
  if (!["json", "sql", "csv"].includes(format)) throw new Error(`Unsupported format "${format}". Use json, sql, or csv.`);
  const dialect = parseDialect(opts.dialect as string | undefined, "--dialect");
  const schema = await loadSchema(opts.schema as string, { dialect: parseDialect(opts.schemaDialect as string | undefined, "--schema-dialect") });
  const rules = opts.rules ? (loadYaml(readFileSync(path.resolve(process.cwd(), opts.rules as string), "utf-8")) as Record<string, ColumnRule>) : undefined;

  const database = generateFromSchema(schema, {
    rows: opts.rows as number | undefined,
    tableRows: parseTableRows(opts.tableRows as string | undefined),
    seed: opts.seed as number | undefined,
    locale: opts.locale as string | undefined,
    referenceDate: opts.referenceDate as string | undefined,
    historyDays: opts.historicalDays as number | undefined,
    tables: (opts.tables as string | undefined)?.split(",").map((t) => t.trim()),
    rules,
  });

  for (const warning of database.warnings) console.error(`warning: ${warning}`);
  const violations = verifyDatabase(database);
  if (violations.length > 0) {
    for (const v of violations) console.error(`  ${v.table}: ${v.constraint} broken by ${v.count} row(s)`);
    throw new Error("Generated data breaks the schema's own constraints; nothing was written. Please report this with your schema.");
  }

  const defaultOutput = format === "csv" ? "./eco-data" : `./eco-data.${format}`;
  const output = opts.stream ? "-" : ((opts.output as string | undefined) ?? defaultOutput);
  const target = output === "-" ? "-" : path.resolve(process.cwd(), output);
  if (opts.stream) await writeChunks("-", ndjsonChunks(database));
  else if (format === "sql") await writeChunks(target, sqlChunks(database, { dialect, ddl: opts.withDdl as boolean | undefined }));
  else if (format === "json") await writeChunks(target, jsonChunks(database));
  else {
    if (target === "-") throw new Error("CSV output is one file per table, so --output must be a directory");
    for (const table of database.tables) await writeChunks(path.join(target, `${table.table.name}.csv`), csvChunks(database, table));
  }

  // stderr, so `--output -` can be piped straight into psql, mysql or sqlite3.
  const total = database.tables.reduce((n, t) => n + t.rows.length, 0);
  const width = Math.max(...database.tables.map((t) => t.table.name.length));
  console.error(`Generated ${total} rows in ${database.tables.length} tables in ${((performance.now() - started) / 1000).toFixed(1)}s (seed ${database.seed}):`);
  for (const { table, rows } of database.tables) console.error(`  ${table.name.padEnd(width)}  ${rows.length}`);
  console.error("Checked: primary keys, foreign keys, unique, NOT NULL, enums and supported CHECKs all hold.");
  if (target !== "-") console.error(`Written to ${target} (${format})`);
}
