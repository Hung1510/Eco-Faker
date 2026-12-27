import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Ajv } from "ajv";
import addFormatsModule from "ajv-formats";
import { load as loadYaml } from "js-yaml";
import { describe, expect, it } from "vitest";
import {
  DIALECTS,
  csvChunks,
  generateFromSchema,
  jsonChunks,
  parseJsonSchema,
  parseSqlSchema,
  sqlChunks,
  toObject,
  verifyDatabase,
  type GeneratedDatabase,
  type SchemaGenerateOptions,
} from "../src/schema/index.js";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/schemas/${name}`, import.meta.url), "utf-8");
const fromSql = (ddl: string, options?: SchemaGenerateOptions): GeneratedDatabase => generateFromSchema(parseSqlSchema(ddl, "postgres"), options);
const rowsOf = (db: GeneratedDatabase, name: string) => db.tables.find((t) => t.table.name === name)!.rows;
const total = (db: GeneratedDatabase): number => db.tables.reduce((n, t) => n + t.rows.length, 0);
const sql = (db: GeneratedDatabase, options = {}): string => [...sqlChunks(db, options)].join("");

type SqliteModule = { DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { all(): Record<string, unknown>[] } } };
// Missing on Node 20. Loaded with require because Vite can't resolve this builtin.
const loadSqlite = (): SqliteModule | null => {
  try {
    return createRequire(import.meta.url)("node:sqlite") as SqliteModule;
  } catch {
    return null;
  }
};
const sqlite = loadSqlite();

describe.each(["saas.postgres.sql", "shop.mysql.sql", "blog.sqlite.sql"])("%s", (file) => {
  const schema = parseSqlSchema(fixture(file));

  it.each([1, 2, 42])("satisfies every constraint with exactly the requested rows (seed %i)", (seed) => {
    const db = generateFromSchema(schema, { rows: 3000, seed });
    expect(verifyDatabase(db)).toEqual([]);
    expect(total(db)).toBe(3000);
  });

  it("gives identical SQL for the same seed and different SQL for another", () => {
    const run = (seed: number): string => sql(generateFromSchema(schema, { rows: 500, seed }));
    expect(run(7)).toBe(run(7));
    expect(run(7)).not.toBe(run(8));
  });

  it.skipIf(!sqlite)("loads into a real SQLite database with foreign keys on", () => {
    const database = new sqlite!.DatabaseSync(":memory:");
    database.exec("PRAGMA foreign_keys = ON");
    database.exec(sql(generateFromSchema(schema, { rows: 1000 }), { dialect: "sqlite", ddl: true }));
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("verifyDatabase", () => {
  const breakRow = (table: string, change: (row: Record<string, unknown>, rows: Record<string, unknown>[]) => void) => {
    const db = generateFromSchema(parseSqlSchema(fixture("saas.postgres.sql")), { rows: 500 });
    const rows = rowsOf(db, table);
    change(rows[0], rows);
    return verifyDatabase(db).map((v) => v.constraint);
  };

  it("catches each kind of violation, so a clean result means something", () => {
    expect(breakRow("users", (r) => (r.first_name = null))).toContain("first_name NOT NULL");
    expect(breakRow("invoices", (r, all) => (r.number = all[1].number))).toContain("UNIQUE (number)");
    expect(breakRow("invoices", (r) => (r.tenant_id = 999_999))).toContain("FOREIGN KEY (tenant_id) -> tenants");
    expect(breakRow("invoices", (r) => (r.total = -1)).join()).toMatch(/total = subtotal/);
    expect(breakRow("tenants", (r) => (r.tier = "gold"))).toContain("tier enum");
    expect(breakRow("tenants", (r) => (r.slug = "x".repeat(61)))).toContain("slug longer than 60");
  });
});

describe("relationships", () => {
  const db = generateFromSchema(parseSqlSchema(fixture("saas.postgres.sql")), { rows: 5000 });

  it("never creates a child before its parent", () => {
    const created = new Map(rowsOf(db, "tenants").map((t) => [t.id, t.created_at as string]));
    expect(rowsOf(db, "users").every((u) => (u.created_at as string) >= created.get(u.tenant_id)!)).toBe(true);
  });

  it("keeps composite tenant keys consistent across both sides of a join table", () => {
    const tenantOf = new Map(rowsOf(db, "users").map((u) => [u.id, u.tenant_id]));
    expect(rowsOf(db, "project_members").every((m) => tenantOf.get(m.user_id) === m.tenant_id)).toBe(true);
  });

  it("numbers lines 1, 2, 3 within each parent", () => {
    const byInvoice = new Map<unknown, number[]>();
    for (const line of rowsOf(db, "invoice_lines")) byInvoice.set(line.invoice_id, [...(byInvoice.get(line.invoice_id) ?? []), line.line_no as number]);
    for (const numbers of byInvoice.values()) expect(numbers.sort((a, b) => a - b)).toEqual(numbers.map((_, i) => i + 1));
  });

  it("only uses reserved example domains for email", () => {
    expect(rowsOf(db, "users").every((u) => /@example\.(com|org|net)$/.test(u.email as string))).toBe(true);
  });

  it("derives a person's email from their name", () => {
    const people = fromSql("CREATE TABLE customers (id int PRIMARY KEY, name text NOT NULL, email text NOT NULL);", { rows: 100 });
    for (const { name, email } of rowsOf(people, "customers") as { name: string; email: string }[]) {
      const last = name.split(" ").pop()!.replace(/[^\w]/g, "").toLowerCase();
      expect(email).toContain(last);
    }
  });

  it("sets a cyclic key with an UPDATE and moves sequences past the generated ids", () => {
    const text = sql(db);
    expect(text).toMatch(/UPDATE "tenants" SET "owner_id" = \d+ WHERE "id" = \d+;/);
    expect(text).toContain(`SELECT setval(pg_get_serial_sequence('"users"', 'id'), ${rowsOf(db, "users").length});`);
    expect(text).toContain("OVERRIDING SYSTEM VALUE");
  });

  it("reports a cycle with no nullable link", () => {
    const cyclic = fromSql("CREATE TABLE a (id int PRIMARY KEY, b_id int NOT NULL REFERENCES b); CREATE TABLE b (id int PRIMARY KEY, a_id int NOT NULL REFERENCES a);", { rows: 20 });
    expect(cyclic.warnings.join()).toMatch(/cycle with no nullable link/);
    expect(verifyDatabase(cyclic)).toEqual([]);
  });
});

describe("limits", () => {
  it("hands rows a full table can't take to the others", () => {
    const db = fromSql("CREATE TABLE flags (on_off boolean PRIMARY KEY); CREATE TABLE logs (id int PRIMARY KEY);", { rows: 100 });
    expect([rowsOf(db, "flags").length, rowsOf(db, "logs").length]).toEqual([2, 98]);
  });

  it("caps a one-to-one table at its parent's size and says so", () => {
    const db = fromSql("CREATE TABLE u (id int PRIMARY KEY); CREATE TABLE p (u_id int PRIMARY KEY REFERENCES u);", { tableRows: { u: 5, p: 9 } });
    expect(rowsOf(db, "p")).toHaveLength(5);
    expect(db.warnings.join()).toMatch(/allows only 5 of the 9/);
  });

  it("fills a join table to 100% without getting stuck", () => {
    const ddl = "CREATE TABLE a (id int PRIMARY KEY); CREATE TABLE b (id int PRIMARY KEY); CREATE TABLE ab (a_id int REFERENCES a, b_id int REFERENCES b, PRIMARY KEY (a_id, b_id));";
    const db = fromSql(ddl, { tableRows: { a: 30, b: 30, ab: 900 } });
    expect(rowsOf(db, "ab")).toHaveLength(900);
    expect(verifyDatabase(db)).toEqual([]);
  });

  it("names the constraint when a CHECK can never pass", () => {
    expect(() => fromSql("CREATE TABLE t (id int PRIMARY KEY, a int NOT NULL CHECK (a <> a));", { rows: 5 })).toThrow(/CHECK \(a <> a\) kept failing/);
  });

  it("rejects an unsupported required type, but skips an optional one with a warning", () => {
    expect(() => fromSql("CREATE TABLE t (id int PRIMARY KEY, g geometry NOT NULL);")).toThrow(/geometry/);
    const db = fromSql("CREATE TABLE t (id int PRIMARY KEY, g geometry);");
    expect(db.tables[0].columns.map((c) => c.name)).toEqual(["id"]);
    expect(db.warnings.join()).toMatch(/geometry/);
  });
});

describe("options", () => {
  const ddl = "CREATE TABLE users (id int PRIMARY KEY, role text NOT NULL, bio text); CREATE TABLE posts (id int PRIMARY KEY, user_id int NOT NULL REFERENCES users); CREATE TABLE other (id int);";

  it("applies rules", () => {
    const db = fromSql(ddl, { rows: 500, rules: { "users.role": { values: ["a", "b"], weights: [1, 0] }, "users.bio": { nullRate: 1 } } });
    expect(new Set(rowsOf(db, "users").map((u) => u.role))).toEqual(new Set(["a"]));
    expect(rowsOf(db, "users").every((u) => u.bio === null)).toBe(true);
  });

  it.each([
    [{ "users.rol": { values: ["a"] } }, /doesn't match/],
    [{ "posts.user_id": { values: [1] } }, /foreign key/],
    [{ "users.role": { nullRate: 0.5 } }, /NOT NULL/],
    [{ "users.role": { faker: "nope.nope" } }, /no method/],
  ])("rejects bad rule %j", (rules, message) => expect(() => fromSql(ddl, { rules })).toThrow(message));

  it("pulls in referenced tables when only some are selected", () => {
    expect(fromSql(ddl, { tables: ["posts"] }).tables.map((t) => t.table.name)).toEqual(["users", "posts"]);
  });

  it("keeps one table's data unchanged when an unrelated table is added", () => {
    const options = { tableRows: { users: 50, posts: 50 } };
    const after = fromSql(`${ddl} CREATE TABLE extra (id int PRIMARY KEY, name text);`, options);
    expect(rowsOf(after, "posts")).toEqual(rowsOf(fromSql(ddl, options), "posts"));
  });
});

describe("output", () => {
  const db = fromSql("CREATE TABLE t (id int PRIMARY KEY, note text, ok boolean, tags text[], at timestamptz, raw bytea);", { rows: 1 });
  db.tables[0].rows[0] = { id: 1, note: "it's a \\ \"test\", ok", ok: true, tags: ['a"b', "c,d"], at: "2026-01-02T03:04:05Z", raw: "beef" };

  it.each([
    ["postgres", `(1, 'it''s a \\ "test", ok', TRUE, '{"a\\"b","c,d"}', '2026-01-02T03:04:05Z', '\\xbeef')`],
    ["mysql", `(1, 'it''s a \\\\ "test", ok', TRUE, '["a\\\\"b","c,d"]', '2026-01-02 03:04:05', X'beef')`],
    ["sqlite", `(1, 'it''s a \\ "test", ok', 1, '["a\\"b","c,d"]', '2026-01-02 03:04:05', X'beef')`],
  ] as const)("escapes values for %s", (dialect, expected) => expect(sql(db, { dialect })).toContain(expected));

  it("quotes CSV and leaves NULL empty", () => {
    expect([...csvChunks(db, db.tables[0])].join("")).toContain(`1,"it's a \\ ""test"", ok",true,"{""a\\""b"",""c,d""}",2026-01-02T03:04:05Z,\\xbeef`);
  });

  it("writes JSON that parses back to the same rows", () => {
    expect(JSON.parse([...jsonChunks(db)].join(""))).toEqual(toObject(db));
  });

  it("covers every dialect it advertises", () => {
    for (const dialect of DIALECTS) expect(sql(db, { dialect, ddl: true })).toContain("CREATE TABLE");
  });
});

describe("OpenAPI", () => {
  const document = loadYaml(fixture("clinic.openapi.yaml")) as Record<string, unknown>;
  const db = generateFromSchema(parseJsonSchema(document), { rows: 600 });
  const data = toObject(db);

  it("treats schemas with an id as entities, not bases, values or errors", () => {
    expect(Object.keys(data)).toEqual(["Staff", "Patient", "Visit"]);
  });

  it("produces documents that Ajv accepts", () => {
    // OpenAPI 3.0's boolean exclusiveMinimum isn't valid in the JSON Schema draft Ajv implements.
    const text = JSON.stringify(document).replace('"minimum":40,"maximum":230,"exclusiveMinimum":true', '"exclusiveMinimum":40,"maximum":230');
    const ajv = new Ajv({ strict: false, multipleOfPrecision: 6 });
    (addFormatsModule as unknown as (a: Ajv) => void)(ajv);
    ajv.addSchema(JSON.parse(text), "doc");
    for (const [name, rows] of Object.entries(data)) {
      const validate = ajv.compile({ $ref: `doc#/components/schemas/${name}` });
      for (const row of rows) expect(validate(row), JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it("embeds the same entities the ids point at", () => {
    type Visit = { patientId: string; staffId: string; staff: { id: string } };
    const patients = data.Patient as unknown as { id: string; visits: Visit[] }[];
    expect(patients.some((p) => p.visits.length > 1)).toBe(true);
    for (const patient of patients) {
      for (const visit of patient.visits) expect([visit.patientId, visit.staff.id]).toEqual([patient.id, visit.staffId]);
    }
  });
});
