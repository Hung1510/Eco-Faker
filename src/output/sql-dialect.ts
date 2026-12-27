import type { Dataset } from "../types.js";
import { datasetToCanonicalRows } from "../introspect/canonical-rows.js";
import { sqlChunks } from "../schema/emit.js";
import type { GeneratedDatabase } from "../schema/generate.js";
import { parseSqlSchema } from "../schema/parse-sql.js";
import type { Dialect } from "../schema/types.js";
import { SCHEMA } from "./sql.js";

/** The built-in store dataset as SQL for any supported dialect, tables included. */
export function datasetSqlChunks(dataset: Dataset, dialect: Dialect): Generator<string> {
  const schema = parseSqlSchema(SCHEMA, "postgres");
  const rowsByTable = datasetToCanonicalRows(dataset);
  const database: GeneratedDatabase = {
    schema,
    seed: dataset.config.seed,
    warnings: [],
    tables: schema.tables.map((table) => {
      const jsonColumns = table.columns.filter((c) => c.kind === "json").map((c) => c.name);
      const rows = (rowsByTable[table.name] ?? []).map((row) => {
        const out = { ...row };
        for (const name of jsonColumns) if (typeof out[name] === "string") out[name] = JSON.parse(out[name] as string);
        return out;
      });
      return { table, columns: table.columns, rows, deferred: [] };
    }),
  };
  return sqlChunks(database, { dialect, ddl: true });
}
