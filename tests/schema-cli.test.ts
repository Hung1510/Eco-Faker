import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const saas = path.join(root, "tests/fixtures/schemas/saas.postgres.sql");
const dir = mkdtempSync(path.join(tmpdir(), "eco-schema-"));
const args = (rest: string[]): string[] => ["--import", "tsx", path.join(root, "src/cli.ts"), ...rest];
const run = (...rest: string[]): string => execFileSync(process.execPath, args(rest), { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28 });
const fail = (...rest: string[]): string => {
  const result = spawnSync(process.execPath, args(rest), { cwd: root, encoding: "utf-8" });
  expect(result.status).toBe(1);
  return result.stderr;
};

describe("eco-faker inspect", () => {
  it("prints relationships and load order", () => {
    const text = run("inspect", saas);
    expect(text).toContain("9 tables, 12 foreign keys (postgres)");
    expect(text).toContain("tenants(owner_id) -> users is part of a cycle");
  });

  it("draws a Mermaid diagram", () => {
    expect(run("inspect", saas, "--format", "mermaid")).toContain('users ||--o| user_profiles : "user_id"');
  });
});

describe("eco-faker generate --schema", () => {
  it("writes nothing but SQL to stdout, so it can be piped", () => {
    const text = run("generate", "--schema", saas, "--rows", "200", "--format", "sql", "-o", "-");
    expect(text.startsWith("-- eco-faker: seed 1, postgres\nBEGIN;\n")).toBe(true);
    expect(text.endsWith("COMMIT;\n")).toBe(true);
  });

  it("writes one CSV per table", () => {
    const out = path.join(dir, "csv");
    run("generate", "--schema", saas, "--rows", "200", "--format", "csv", "-o", out);
    expect(readdirSync(out)).toHaveLength(9);
  });

  it("rejects options that belong to the other mode", () => {
    expect(fail("generate", "--schema", saas, "--users", "5")).toContain("--users only applies to the built-in");
    expect(fail("generate", "--with-ddl")).toContain("--with-ddl needs --schema");
  });
});

describe("built-in dataset", () => {
  const generate = (name: string, ...rest: string[]): string => {
    const out = path.join(dir, name);
    run("generate", "--seed", "42", "--reference-date", "2026-01-01", "-o", out, ...rest);
    return readFileSync(out, "utf-8");
  };

  it("is byte-identical across runs with --seed and --reference-date", () => {
    expect(generate("a.json", "--users", "20")).toBe(generate("b.json", "--users", "20"));
  });

  it("lands within 5% of --rows", () => {
    const data = JSON.parse(generate("rows.json", "--rows", "20000")) as Record<string, unknown>;
    const count = Object.values(data).reduce((n: number, v) => (Array.isArray(v) ? n + v.length : n), 0);
    expect(Math.abs(count - 20_000)).toBeLessThan(1000);
  });

  it("writes MySQL types and quoting with --dialect mysql", () => {
    const text = generate("m.sql", "--users", "5", "--format", "sql", "--dialect", "mysql");
    expect(text).toContain("`parent_category_id` VARCHAR(255)");
    expect(text).not.toMatch(/JSONB|TIMESTAMPTZ/);
  });
});
