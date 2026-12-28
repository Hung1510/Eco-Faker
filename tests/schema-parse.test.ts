import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectDialect, parseJsonSchema, parseSqlSchema, type DatabaseSchema, type TableDef } from "../src/schema/index.js";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/schemas/${name}`, import.meta.url), "utf-8");
const table = (schema: DatabaseSchema, name: string): TableDef => schema.tables.find((t) => t.name === name)!;
const column = (schema: DatabaseSchema, name: string, col: string) => table(schema, name).columns.find((c) => c.name === col)!;

describe("detectDialect", () => {
  it.each([
    ["saas.postgres.sql", "postgres"],
    ["shop.mysql.sql", "mysql"],
    ["blog.sqlite.sql", "sqlite"],
  ])("%s is %s", (file, dialect) => expect(detectDialect(fixture(file))).toBe(dialect));

  it("ignores backticks inside string literals", () => {
    expect(detectDialect("CREATE TABLE t (a text DEFAULT 'use `code`');")).toBe("postgres");
  });
});

describe("parseSqlSchema: Postgres", () => {
  const schema = parseSqlSchema(fixture("saas.postgres.sql"));

  it("parses every construct in the fixture without warnings, and skips COPY data", () => {
    expect(schema.warnings).toEqual([]);
    expect(schema.tables).toHaveLength(9);
  });

  it("resolves enums, domains, identity, arrays and computed columns", () => {
    expect(column(schema, "tenants", "tier").enumValues).toEqual(["free", "pro", "enterprise"]);
    expect(column(schema, "tenants", "id")).toMatchObject({ autoIncrement: true, identityAlways: true, nullable: false });
    expect(column(schema, "invoices", "tax")).toMatchObject({ kind: "decimal", precision: 12, scale: 2 });
    expect(column(schema, "users", "tags")).toMatchObject({ kind: "string", isArray: true });
    expect(column(schema, "users", "full_name").computed).toBe(true);
  });

  it("reads keys added later by ALTER TABLE and CREATE UNIQUE INDEX, including on lower(col)", () => {
    expect(table(schema, "users").uniques).toEqual([["tenant_id", "email"], ["tenant_id", "id"]]);
    expect(table(schema, "tenants").foreignKeys).toEqual([{ columns: ["owner_id"], refTable: "users", refColumns: ["id"] }]);
  });

  it("points REFERENCES without a column list at the primary key", () => {
    expect(table(schema, "invoice_lines").foreignKeys[0].refColumns).toEqual(["id"]);
  });

  it("folds unquoted names to lowercase and keeps quoted ones", () => {
    const parsed = parseSqlSchema('CREATE TABLE Users (ID int PRIMARY KEY, "createdAt" date);', "postgres");
    expect(parsed.tables[0].name).toBe("users");
    expect(parsed.tables[0].columns.map((c) => c.name)).toEqual(["id", "createdAt"]);
  });

  it("keeps non-default schemas in the name", () => {
    const parsed = parseSqlSchema("CREATE TABLE billing.invoices (id int);", "postgres");
    expect(parsed.tables[0]).toMatchObject({ name: "billing.invoices", path: ["billing", "invoices"] });
  });

  it("survives defaults containing keywords, casts and nested calls", () => {
    const parsed = parseSqlSchema(
      "CREATE TABLE t (a text DEFAULT ('NOT NULL, UNIQUE' || lower('X'))::text NOT NULL, b int DEFAULT -1 UNIQUE, c timestamptz DEFAULT (now() + interval '1 day'), d text DEFAULT NULL);",
      "postgres"
    );
    expect(parsed.tables[0].columns.map((c) => [c.name, c.nullable])).toEqual([["a", false], ["b", true], ["c", true], ["d", true]]);
    expect(parsed.tables[0].uniques).toEqual([["b"]]);
  });

  it("warns about a CHECK it can't evaluate instead of ignoring it", () => {
    const parsed = parseSqlSchema("CREATE TABLE t (a text CHECK (my_func(a)));", "postgres");
    expect(parsed.warnings[0]).toMatch(/unsupported syntax/);
  });

  it("rejects a file with no tables", () => {
    expect(() => parseSqlSchema("SELECT 1;")).toThrow(/No CREATE TABLE/);
  });
});

describe("parseSqlSchema: MySQL and SQLite", () => {
  const shop = parseSqlSchema(fixture("shop.mysql.sql"));
  const blog = parseSqlSchema(fixture("blog.sqlite.sql"));

  it("tells an index from a column named key", () => {
    expect(table(shop, "categories").columns.map((c) => c.name)).toContain("key");
    expect(table(shop, "customers").columns.map((c) => c.name)).not.toContain("KEY");
  });

  it("maps tinyint(1), unsigned ranges, enums with quotes and binary lengths", () => {
    expect(column(shop, "customers", "is_active").kind).toBe("boolean");
    expect(column(shop, "order_items", "quantity")).toMatchObject({ min: 0, max: 255 });
    expect(column(shop, "customers", "loyalty").enumValues).toContain("it's gold");
    expect(column(shop, "products", "thumb")).toMatchObject({ kind: "binary", maxLength: 16 });
  });

  it("handles bracketed names, untyped columns and rowid aliases", () => {
    expect(column(blog, "posts", "body").kind).toBe("string");
    expect(column(blog, "posts", "id").autoIncrement).toBe(true);
    expect(table(blog, "posts").foreignKeys[1]).toEqual({ columns: ["reply_to"], refTable: "posts", refColumns: ["id"] });
  });
});

describe("parseJsonSchema", () => {
  it("infers a foreign key from customerId when Customer exists", () => {
    const schema = parseJsonSchema({
      $defs: {
        Customer: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
        Order: { type: "object", required: ["id"], properties: { id: { type: "integer" }, customerId: { type: "integer" }, warehouseId: { type: "integer" } } },
      },
    });
    expect(table(schema, "Order").foreignKeys).toEqual([{ columns: ["customerId"], refTable: "Customer", refColumns: ["id"] }]);
  });

  it("treats a bare object schema as one table named after its title", () => {
    const schema = parseJsonSchema({ title: "Blog Post", type: "object", properties: { heading: { type: "string" } } });
    expect(schema.tables.map((t) => t.name)).toEqual(["Blog_Post"]);
  });

  it("explains a broken $ref", () => {
    const document = { title: "A", type: "object", properties: { id: { type: "integer" }, b: { $ref: "#/$defs/Missing" } } };
    expect(() => parseJsonSchema(document)).toThrow(/Broken \$ref/);
  });
});
