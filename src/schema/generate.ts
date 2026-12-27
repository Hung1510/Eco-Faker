import { Faker } from "@faker-js/faker";
import { resolveLocaleModules } from "../locales.js";
import { Rng } from "../rng.js";
import { evaluate, passesCheck } from "./check-expr.js";
import { allocateRows, finiteDomains, planTables, type FiniteDomain, type TablePlan } from "./plan.js";
import { findColumn, findTable, uniqueSets, type ColumnDef, type DatabaseSchema, type ForeignKeyDef, type Row, type TableDef } from "./types.js";
import { isRareEvent, makeUuid, makeValue, sequentialValue, type ValueContext } from "./values.js";

/** Fixed so the same seed gives the same bytes on any day; override with `referenceDate`. */
export const DEFAULT_REFERENCE_DATE = "2026-01-01T00:00:00Z";

export interface ColumnRule {
  /** Allowed values, picked evenly unless `weights` is given. */
  values?: (string | number | boolean)[];
  weights?: number[];
  min?: number;
  max?: number;
  /** 0..1 chance of NULL. Only for nullable columns. */
  nullRate?: number;
  /** A faker method path, e.g. "commerce.productName". */
  faker?: string;
}

export interface SchemaGenerateOptions {
  /** Total rows across every table (default 1000). */
  rows?: number;
  /** Exact counts for specific tables, e.g. `{ users: 500 }`. */
  tableRows?: Record<string, number>;
  seed?: number;
  locale?: string;
  /** "Now" for generated dates. */
  referenceDate?: string | number | Date;
  /** How far back dates go (default 365). */
  historyDays?: number;
  /** Only these tables, plus everything they reference. */
  tables?: string[];
  /** Per-column overrides keyed by "table.column". */
  rules?: Record<string, ColumnRule>;
}

export interface GeneratedTable {
  table: TableDef;
  /** Columns actually written: computed and unsupported ones are left to the database. */
  columns: ColumnDef[];
  rows: Row[];
  /** Nullable foreign keys that point at a later table, so SQL has to set them afterwards. */
  deferred: ForeignKeyDef[];
}

export interface GeneratedDatabase {
  schema: DatabaseSchema;
  seed: number;
  tables: GeneratedTable[];
  warnings: string[];
}

interface TableState extends GeneratedTable {
  plan: TablePlan;
  times: number[];
  /** Lazy lookup of row indexes by a set of column values. */
  indexes: Map<string, Map<string, number[]>>;
}

const DAY = 86_400_000;
const MAX_ATTEMPTS = 1000;
const NULL_RATE = 0.1;
const RARE_EVENT_NULL_RATE = 0.85;

export function generateFromSchema(input: DatabaseSchema, options: SchemaGenerateOptions = {}): GeneratedDatabase {
  const schema = options.tables ? selectTables(input, options.tables) : input;
  const seed = options.seed ?? 1;
  const now = new Date(options.referenceDate ?? DEFAULT_REFERENCE_DATE).getTime();
  if (Number.isNaN(now)) throw new Error(`Invalid reference date "${String(options.referenceDate)}"`);
  const total = options.rows ?? 1000;
  if (!Number.isInteger(total) || total < 1) throw new Error(`rows must be a positive integer, got ${total}`);

  const rules = resolveRules(schema, options.rules ?? {});
  const { plans, warnings: planWarnings } = planTables(schema);
  for (const plan of plans) applyRules(plan, rules);
  const explicit = resolveTableRows(schema, options.tableRows ?? {});
  const { counts, warnings: countWarnings } = allocateRows(plans, total, explicit);
  const warnings = [...schema.warnings, ...planWarnings, ...countWarnings];

  const states = new Map<string, TableState>();
  for (const plan of plans) {
    // Seeding per table keeps one table's data stable when another one changes.
    const tableSeed = hashSeed(seed, plan.table.name);
    const faker = new Faker({ locale: resolveLocaleModules(options.locale ?? "en-US") });
    faker.seed(tableSeed);
    const ctx = { faker, rng: new Rng(tableSeed), now, document: schema.document };
    const state = fillTable(plan, counts.get(plan.table.name)!, states, ctx, rules, (options.historyDays ?? 365) * DAY, warnings);
    states.set(plan.table.name, state);
  }
  for (const state of states.values()) fillDeferred(state, states, new Rng(hashSeed(seed, `${state.table.name}:deferred`)));
  return { schema, seed, tables: [...states.values()].map(({ table, columns, rows, deferred }) => ({ table, columns, rows, deferred })), warnings };
}

/** FNV-1a over the name, mixed with the seed. */
function hashSeed(seed: number, name: string): number {
  let hash = 0x811c9dc5 ^ seed;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

function selectTables(schema: DatabaseSchema, names: string[]): DatabaseSchema {
  const wanted = new Set<TableDef>();
  const add = (name: string): void => {
    const table = findTable(schema, name);
    if (!table) throw new Error(`Unknown table "${name}". Tables in this schema: ${schema.tables.map((t) => t.name).join(", ")}`);
    if (wanted.has(table)) return;
    wanted.add(table);
    table.foreignKeys.forEach((fk) => add(fk.refTable));
    table.columns.forEach((c) => c.embed && add(c.embed.table));
  };
  names.forEach(add);
  return { ...schema, tables: schema.tables.filter((t) => wanted.has(t)) };
}

function resolveTableRows(schema: DatabaseSchema, tableRows: Record<string, number>): Record<string, number> {
  const resolved: Record<string, number> = {};
  for (const [name, count] of Object.entries(tableRows)) {
    const table = findTable(schema, name);
    if (!table) throw new Error(`Unknown table "${name}" in table row counts. Tables: ${schema.tables.map((t) => t.name).join(", ")}`);
    if (!Number.isInteger(count) || count < 0) throw new Error(`Row count for ${name} must be a whole number, got ${count}`);
    resolved[table.name] = count;
  }
  return resolved;
}

function resolveRules(schema: DatabaseSchema, rules: Record<string, ColumnRule>): Map<string, ColumnRule> {
  const resolved = new Map<string, ColumnRule>();
  for (const [key, rule] of Object.entries(rules)) {
    const split = key.lastIndexOf(".");
    const table = split > 0 ? findTable(schema, key.slice(0, split)) : undefined;
    const column = table && findColumn(table, key.slice(split + 1));
    if (!table || !column) throw new Error(`Rule "${key}" doesn't match any table.column in this schema`);
    if (table.foreignKeys.some((fk) => fk.columns.includes(column.name)) && (rule.values || rule.faker || rule.min !== undefined || rule.max !== undefined)) {
      throw new Error(`Rule "${key}": foreign key values come from the referenced table; only nullRate can be set`);
    }
    if (rule.weights && rule.weights.length !== rule.values?.length) throw new Error(`Rule "${key}": weights must have one entry per value`);
    if (rule.nullRate && !column.nullable && !column.optional) throw new Error(`Rule "${key}": nullRate is set but the column is NOT NULL`);
    resolved.set(`${table.name}.${column.name}`, rule);
  }
  return resolved;
}

function applyRules(plan: TablePlan, rules: Map<string, ColumnRule>): void {
  for (const column of plan.columns.values()) {
    const rule = rules.get(`${plan.table.name}.${column.name}`);
    if (rule?.values) column.enumValues = rule.values;
    if (rule?.min !== undefined) column.min = Math.max(column.min ?? -Infinity, rule.min);
    if (rule?.max !== undefined) column.max = Math.min(column.max ?? Infinity, rule.max);
  }
}

function callFaker(faker: Faker, method: string, key: string): unknown {
  const [module, name] = method.split(".");
  const target = (faker as unknown as Record<string, Record<string, unknown>>)[module]?.[name ?? ""];
  if (typeof target !== "function") throw new Error(`Rule "${key}": faker has no method "${method}"`);
  const value = target.call((faker as unknown as Record<string, unknown>)[module]);
  return value instanceof Date ? value.toISOString() : value;
}

function fillTable(
  plan: TablePlan,
  count: number,
  states: Map<string, TableState>,
  base: Omit<ValueContext, "rowTime">,
  rules: Map<string, ColumnRule>,
  history: number,
  warnings: string[]
): TableState {
  const { table } = plan;
  const { rng } = base;
  const columns = writableColumns(plan, warnings);
  const state: TableState = { table, columns, rows: [], deferred: plan.deferred, plan, times: [], indexes: new Map() };

  const [enumerated] = finiteDomains(plan).map((domain) => new DomainWalker(domain, states, rng));
  const sets = uniqueSets(table).filter((set) => !plan.deferred.some((fk) => fk.columns.some((c) => set.includes(c))));
  const seen = sets.map(() => new Set<string>());
  const counters = new Map<string, number>();
  // Wider keys first, so a composite key fixes the shared columns that narrower keys must then agree with.
  const foreignKeys = table.foreignKeys.filter((fk) => !plan.deferred.includes(fk)).sort((a, b) => b.columns.length - a.columns.length);
  const deferredColumns = new Set(plan.deferred.flatMap((fk) => fk.columns));
  const plain = columns.filter((c) => !deferredColumns.has(c.name) && !c.embed);
  const lineNumbers = findLineNumbers(plan, sets);

  for (let index = 0; index < count; index++) {
    let collided: string[] | null = null;
    let failure = "";
    for (let attempt = 0; ; attempt++) {
      if (attempt === MAX_ATTEMPTS && collided && index > 0) {
        warnings.push(`${table.name}: stopped at ${index} of ${count} rows, ${failure}`);
        return state;
      }
      if (attempt === MAX_ATTEMPTS) {
        throw new Error(`Couldn't generate row ${index + 1} of ${table.name} after ${MAX_ATTEMPTS} attempts: ${failure}. Narrow it with a rule, or ask for fewer rows.`);
      }
      const row: Row = {};
      const parentTimes: number[] = [];
      const fixed = enumerated?.next();
      if (enumerated && !fixed) {
        warnings.push(`${table.name}: stopped at ${index} of ${count} rows, every combination its constraints allow is used`);
        return state;
      }
      if (fixed) {
        Object.assign(row, fixed.values);
        parentTimes.push(...fixed.times);
      }
      const linked = foreignKeys.every((fk) => {
        const time = pickParent(fk, table, row, index, states, state, rng, rules);
        if (time !== null) parentTimes.push(time);
        return time !== null;
      });
      if (!linked) {
        failure = "no parent rows satisfy its overlapping foreign keys";
        continue;
      }

      const earliest = Math.max(base.now - history, ...parentTimes);
      const rowTime = earliest + rng.next() * Math.max(base.now - earliest, 0);
      const ctx: ValueContext = { ...base, rowTime };
      for (const column of plain) {
        if (column.name in row) continue;
        row[column.name] = columnValue(plan, plan.columns.get(column.name)!, row, index, ctx, rules);
      }
      for (const { line, prefix } of lineNumbers) {
        const key = `${line}\0${keyOf(row, prefix)}`;
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        row[line] = next;
      }
      // Two passes, so a derived column can feed another one.
      for (let pass = 0; pass < 2; pass++) for (const { column, expr } of plan.derived) row[column] = roundTo(evaluate(expr, row), plan.columns.get(column)!);

      if (collided && attempt > 2) {
        const name = collided.find((c) => !table.foreignKeys.some((fk) => fk.columns.includes(c)));
        const n = (counters.get(name ?? "") ?? 0) + 1;
        const replacement = name && sequentialValue(plan.columns.get(name)!, n, row[name]);
        if (name && replacement !== null) {
          counters.set(name, n);
          row[name] = replacement;
        }
      }

      const broken = table.checks.find((check) => check.expr && !passesCheck(check.expr, row));
      if (broken) {
        failure = `CHECK (${broken.source}) kept failing`;
        continue;
      }
      const keys = sets.map((set) => (set.some((c) => row[c] === null || row[c] === undefined) ? null : keyOf(row, set)));
      const clash = keys.findIndex((key, i) => key !== null && seen[i].has(key));
      if (clash !== -1) {
        collided = sets[clash];
        failure = `no unused value left for unique (${collided.join(", ")})`;
        continue;
      }
      keys.forEach((key, i) => key !== null && seen[i].add(key));
      state.rows.push(row);
      state.times.push(rowTime);
      break;
    }
  }
  return state;
}

/** Case-insensitive, because MySQL's default collation treats 'A' and 'a' as duplicates. */
function keyOf(row: Row, columns: string[]): string {
  return columns.map((c) => (typeof row[c] === "string" ? (row[c] as string).toLowerCase() : JSON.stringify(row[c]))).join("\0");
}

function roundTo(value: unknown, column: ColumnDef): unknown {
  return typeof value === "number" ? Number(value.toFixed(column.kind === "integer" ? 0 : (column.scale ?? 6))) : value;
}

function writableColumns(plan: TablePlan, warnings: string[]): ColumnDef[] {
  return plan.table.columns.filter((column) => {
    if (column.computed) return false;
    if (column.kind !== "unknown") return true;
    if (!column.nullable && !column.hasDefault) {
      throw new Error(`${plan.table.name}.${column.name}: type "${column.rawType}" isn't supported, and the column is NOT NULL without a default`);
    }
    warnings.push(`${plan.table.name}.${column.name}: type "${column.rawType}" isn't supported, left to its ${column.hasDefault ? "default" : "NULL"}`);
    return false;
  });
}

function columnValue(plan: TablePlan, column: ColumnDef, row: Row, index: number, ctx: ValueContext, rules: Map<string, ColumnRule>): unknown {
  const { table } = plan;
  const key = `${table.name}.${column.name}`;
  const rule = rules.get(key);
  if (column.nullable || column.optional) {
    const rate = rule?.nullRate ?? (isRareEvent(column.name) ? RARE_EVENT_NULL_RATE : NULL_RATE);
    if (ctx.rng.chance(rate)) return null;
  }
  if (rule?.values) return ctx.rng.weighted(rule.values.map((value, i) => [value, rule.weights?.[i] ?? 1] as const));
  if (rule?.faker) return callFaker(ctx.faker, rule.faker, key);

  const isOnlyKey = table.primaryKey.length === 1 && table.primaryKey[0] === column.name;
  if (column.kind === "integer" && (isOnlyKey || column.autoIncrement) && !column.enumValues) {
    return Math.max(column.min ?? 1, 1) + index * (column.multipleOf ?? 1);
  }
  if (isOnlyKey && column.kind === "string" && !column.pattern && !column.enumValues && (column.maxLength ?? 36) >= 36 && /id$/i.test(column.name)) return makeUuid(ctx.rng);
  return makeValue(column, table.name, row, ctx);
}

/** In UNIQUE (order_id, line_no), line_no should count 1, 2, 3 within each order. */
function findLineNumbers(plan: TablePlan, sets: string[][]): { line: string; prefix: string[] }[] {
  const { table, columns } = plan;
  return sets.flatMap((set) => {
    if (set.length < 2) return [];
    const isForeign = (name: string): boolean => table.foreignKeys.some((fk) => fk.columns.includes(name));
    const own = set.filter((name) => !isForeign(name));
    if (own.length !== 1) return [];
    const column = columns.get(own[0])!;
    const bounded = column.enumValues !== undefined || (column.max !== undefined && column.max < 32_767) || (column.min ?? 1) > 1;
    return column.kind === "integer" && !column.isArray && !bounded && !column.autoIncrement ? [{ line: own[0], prefix: set.filter(isForeign) }] : [];
  });
}

/**
 * Points one foreign key at a parent row and returns when that parent was created.
 * Returns null if columns already set by another key leave no matching parent.
 */
function pickParent(
  fk: ForeignKeyDef,
  table: TableDef,
  row: Row,
  index: number,
  states: Map<string, TableState>,
  self: TableState,
  rng: Rng,
  rules: Map<string, ColumnRule>
): number | null {
  const assigned = fk.columns.map((c, i) => i).filter((i) => fk.columns[i] in row);
  if (fk.columns.some((c) => row[c] === null)) return 0;
  const nullableAt = fk.columns.filter((c, i) => !assigned.includes(i) && !table.primaryKey.includes(c) && isNullable(table, c));
  const nullRate = nullableAt.map((c) => rules.get(`${table.name}.${c}`)?.nullRate).find((r) => r !== undefined);
  const setNull = (): number => {
    for (const c of nullableAt) row[c] = null;
    return 0;
  };
  const isSelf = fk.refTable === table.name;
  if (nullableAt.length > 0 && rng.chance(nullRate ?? (isSelf ? 0.25 : NULL_RATE))) return setNull();

  const parent = isSelf ? self : states.get(fk.refTable)!;
  if (isSelf && index === 0) {
    if (nullableAt.length > 0) return setNull();
    // A NOT NULL self-reference can only start with a row that points at itself.
    pendingSelfReference(fk, table, row, self, index);
    return 0;
  }
  let candidate: number;
  if (assigned.length === 0) {
    if (parent.rows.length === 0) {
      if (nullableAt.length > 0) return setNull();
      throw new Error(`${table.name} needs rows in ${fk.refTable}, which has none`);
    }
    // Skewed on purpose: some parents have many children, most have few.
    candidate = Math.floor(parent.rows.length * rng.next() ** 1.5);
  } else {
    const matches = lookup(parent, assigned.map((i) => fk.refColumns[i])).get(keyOf(row, assigned.map((i) => fk.columns[i])));
    if (!matches) return nullableAt.length > 0 ? setNull() : null;
    candidate = rng.pick(matches);
  }
  fk.columns.forEach((c, i) => (row[c] = parent.rows[candidate][fk.refColumns[i]]));
  return parent.times[candidate];
}

function pendingSelfReference(fk: ForeignKeyDef, table: TableDef, row: Row, self: TableState, index: number): void {
  fk.columns.forEach((c, i) => {
    const target = self.plan.columns.get(fk.refColumns[i])!;
    if (target.kind !== "integer") throw new Error(`${table.name}.${c} is a NOT NULL self-reference to a non-integer key, which isn't supported`);
    row[c] = Math.max(target.min ?? 1, 1) + index;
  });
}

function isNullable(table: TableDef, column: string): boolean {
  const def = table.columns.find((c) => c.name === column)!;
  return def.nullable || def.optional === true;
}

function lookup(state: TableState, columns: string[]): Map<string, number[]> {
  const name = columns.join("\0");
  let index = state.indexes.get(name);
  if (!index) {
    index = new Map();
    for (let i = 0; i < state.rows.length; i++) {
      const key = keyOf(state.rows[i], columns);
      const bucket = index.get(key);
      if (bucket) bucket.push(i);
      else index.set(key, [i]);
    }
    state.indexes.set(name, index);
  }
  return index;
}

function fillDeferred(state: TableState, states: Map<string, TableState>, rng: Rng): void {
  for (const fk of state.deferred) {
    const parents = states.get(fk.refTable)!.rows;
    const isUnique = uniqueSets(state.table).some((set) => set.every((c) => fk.columns.includes(c)));
    const order = isUnique ? rng.shuffle(parents.map((_, i) => i)) : null;
    const nullable = fk.columns.some((c) => isNullable(state.table, c) && !state.table.primaryKey.includes(c));
    state.rows.forEach((row, index) => {
      const at = order ? order[index] : rng.int(0, parents.length - 1);
      const target = parents.length === 0 || (nullable && rng.chance(NULL_RATE)) ? undefined : parents[at];
      if (!target && !nullable) throw new Error(`${state.table.name}(${fk.columns.join(", ")}) needs more rows in ${fk.refTable}`);
      fk.columns.forEach((c, i) => (row[c] = target ? target[fk.refColumns[i]] : null));
    });
  }
}

/** Visits every combination of a finite domain once, in shuffled order, without storing them. */
class DomainWalker {
  private readonly sizes: number[];
  private readonly total: bigint;
  private readonly step: bigint;
  private readonly offset: bigint;
  private position = 0n;

  constructor(
    private readonly domain: FiniteDomain,
    private readonly states: Map<string, TableState>,
    rng: Rng
  ) {
    this.sizes = domain.parts.map((part) => ("fk" in part ? states.get(part.fk.refTable)!.rows.length : part.values.length));
    this.total = this.sizes.reduce((n, size) => n * BigInt(size), 1n);
    this.offset = this.total > 0n ? BigInt(rng.int(0, 2 ** 31)) % this.total : 0n;
    // A step coprime with the total makes i * step + offset a permutation.
    let step = this.total > 2n ? (this.total * 618_033n) / 1_000_000n + BigInt(rng.int(0, 1000)) : 1n;
    while (gcd(step, this.total) !== 1n && this.total > 1n) step++;
    this.step = step;
  }

  next(): { values: Row; times: number[] } | null {
    if (this.position >= this.total) return null;
    let code = (this.position++ * this.step + this.offset) % this.total;
    const values: Row = {};
    const times: number[] = [];
    this.domain.parts.forEach((part, i) => {
      const size = BigInt(this.sizes[i]);
      const at = Number(code % size);
      code /= size;
      if ("fk" in part) {
        const parent = this.states.get(part.fk.refTable)!;
        part.fk.columns.forEach((c, j) => (values[c] = parent.rows[at][part.fk.refColumns[j]]));
        times.push(parent.times[at]);
      } else values[part.column] = part.values[at];
    });
    return { values, times };
  }
}

function gcd(a: bigint, b: bigint): bigint {
  while (b > 0n) [a, b] = [b, a % b];
  return a;
}
