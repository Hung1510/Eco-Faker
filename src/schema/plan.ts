import { evaluate, type Expr } from "./check-expr.js";
import { findTable, uniqueSets, type ColumnDef, type DatabaseSchema, type ForeignKeyDef, type TableDef } from "./types.js";

/** A column set small enough to enumerate: each part is a foreign key's parents or a column's few values. */
export interface FiniteDomain {
  columns: string[];
  parts: ({ fk: ForeignKeyDef } | { column: string; values: unknown[] })[];
}

export interface TablePlan {
  table: TableDef;
  /** Columns with CHECK bounds folded in. */
  columns: Map<string, ColumnDef>;
  /** Foreign keys filled in after every table exists, because their target comes later. */
  deferred: ForeignKeyDef[];
  /** `column = expression` checks, solved directly since random draws would never hit them. */
  derived: { column: string; expr: Expr }[];
}

/** Largest value list worth enumerating for a unique constraint. */
const MAX_ENUMERABLE = 1000;

/** Parents before children. Cycles are broken at a nullable foreign key when there is one. */
export function planTables(schema: DatabaseSchema): { plans: TablePlan[]; warnings: string[] } {
  const warnings: string[] = [];
  const pending = new Set(schema.tables);
  const done = new Set<string>();
  const plans: TablePlan[] = [];
  const isNullable = (table: TableDef, fk: ForeignKeyDef): boolean =>
    fk.columns.some((c) => table.columns.find((col) => col.name === c)!.nullable && !table.primaryKey.includes(c));
  const blockers = (table: TableDef): ForeignKeyDef[] => table.foreignKeys.filter((fk) => fk.refTable !== table.name && !done.has(fk.refTable));

  while (pending.size > 0) {
    let next = [...pending].find((t) => blockers(t).length === 0);
    let deferred: ForeignKeyDef[] = [];
    if (!next) {
      const inCycle = [...pending].filter((t) => isInCycle(schema, t, pending));
      next = inCycle.find((t) => blockers(t).every((fk) => isNullable(t, fk))) ?? inCycle[0];
      deferred = blockers(next);
      const hard = deferred.filter((fk) => !isNullable(next!, fk));
      if (hard.length > 0) {
        warnings.push(
          `${next.name} is in a foreign key cycle with no nullable link (via ${hard.map((fk) => fk.refTable).join(", ")}); the data is consistent, but loading it needs deferred or disabled constraints`
        );
      }
    }
    pending.delete(next);
    done.add(next.name);
    plans.push({ table: next, deferred, ...applyChecks(next) });
  }
  return { plans, warnings };
}

/** Whether following foreign keys from `start` leads back to it, staying among unplaced tables. */
function isInCycle(schema: DatabaseSchema, start: TableDef, pending: Set<TableDef>): boolean {
  const seen = new Set<TableDef>();
  const stack = [start];
  while (stack.length > 0) {
    const table = stack.pop()!;
    for (const fk of table.foreignKeys) {
      if (fk.refTable === table.name) continue;
      const target = findTable(schema, fk.refTable)!;
      if (target === start) return true;
      if (!pending.has(target) || seen.has(target)) continue;
      seen.add(target);
      stack.push(target);
    }
  }
  return false;
}

/** Turn simple checks into column bounds so rows mostly pass first time; every check is still evaluated later. */
function applyChecks(table: TableDef): Pick<TablePlan, "columns" | "derived"> {
  const columns = new Map(table.columns.map((c) => [c.name, { ...c }]));
  const derived: TablePlan["derived"] = [];

  const visit = (expr: Expr): void => {
    if (expr.type === "logic" && expr.op === "AND") {
      visit(expr.left);
      visit(expr.right);
    } else if (expr.type === "logic" && expr.op === "OR") {
      // `x IS NULL OR <check on x>` constrains x the same way <check on x> does.
      const [nullTest, other] = expr.left.type === "isNull" ? [expr.left, expr.right] : [expr.right, expr.left];
      if (nullTest.type === "isNull" && nullTest.operand.type === "column") visit(other);
      const values = equalityList(expr);
      if (values) columns.get(values.column)!.enumValues = values.values;
    } else if (expr.type === "in" && expr.operand.type === "column" && expr.list.every((i) => i.type === "literal")) {
      const allowed = expr.list.map((i) => evaluate(i, {})).filter((v) => v !== null) as (string | number)[];
      const column = columns.get(expr.operand.name)!;
      column.enumValues = column.enumValues ? column.enumValues.filter((v) => allowed.includes(v as string)) : allowed;
    } else if (expr.type === "binary") visitComparison(expr);
  };

  const visitComparison = (expr: Extract<Expr, { type: "binary" }>): void => {
    let { op, left, right } = expr;
    if (left.type === "literal") {
      const flipped: Record<string, string> = { "<": ">", ">": "<", "<=": ">=", ">=": "<=" };
      [left, right, op] = [right, left, flipped[op] ?? op];
    }
    if (op === "=" && left.type === "column" && right.type !== "literal") {
      derived.push({ column: left.name, expr: right });
      return;
    }
    if (right.type !== "literal" || right.value === null) return;
    if (op === "=" && left.type === "column") columns.get(left.name)!.enumValues = [right.value];
    if (op === "~" && left.type === "column") columns.get(left.name)!.pattern = String(right.value);

    const isLength = left.type === "call" && /LENGTH$/.test(left.name);
    const target = isLength ? unwrapColumn((left as Extract<Expr, { type: "call" }>).args[0]) : left.type === "column" ? left.name : null;
    const bound = Number(right.value);
    if (!target || Number.isNaN(bound) || typeof right.value === "boolean") return;
    const column = columns.get(target)!;
    const step = isLength || column.kind === "integer" ? 1 : 10 ** -(column.scale ?? 2);
    const exact = isLength && op === "=";
    const lower = op === ">" ? bound + step : op === ">=" || exact ? bound : undefined;
    const upper = op === "<" ? bound - step : op === "<=" || exact ? bound : undefined;
    const [minKey, maxKey] = isLength ? (["minLength", "maxLength"] as const) : (["min", "max"] as const);
    if (lower !== undefined) column[minKey] = Math.max(column[minKey] ?? -Infinity, lower);
    if (upper !== undefined) column[maxKey] = Math.min(column[maxKey] ?? Infinity, upper);
  };

  for (const check of table.checks) if (check.expr) visit(check.expr);
  return { columns, derived };
}

function unwrapColumn(expr: Expr | undefined): string | null {
  if (expr?.type === "column") return expr.name;
  return expr?.type === "call" ? unwrapColumn(expr.args[0]) : null;
}

/** `x = 'a' OR x = 'b'` is an IN list in disguise. */
function equalityList(expr: Expr): { column: string; values: (string | number | boolean)[] } | null {
  if (expr.type === "logic" && expr.op === "OR") {
    const left = equalityList(expr.left);
    const right = equalityList(expr.right);
    return left && right && left.column === right.column ? { column: left.column, values: [...left.values, ...right.values] } : null;
  }
  if (expr.type === "binary" && expr.op === "=" && expr.left.type === "column" && expr.right.type === "literal" && expr.right.value !== null) {
    return { column: expr.left.name, values: [expr.right.value] };
  }
  return null;
}

/** The unique sets of a table that can be enumerated outright instead of drawn at random. */
export function finiteDomains(plan: TablePlan): FiniteDomain[] {
  const { table, columns, deferred } = plan;
  return uniqueSets(table).flatMap((set) => {
    const parts: FiniteDomain["parts"] = [];
    const covered = new Set<string>();
    for (const fk of table.foreignKeys) {
      const usable = !deferred.includes(fk) && fk.refTable !== table.name && fk.columns.every((c) => set.includes(c) && !covered.has(c));
      if (!usable) continue;
      fk.columns.forEach((c) => covered.add(c));
      parts.push({ fk });
    }
    for (const name of set) {
      if (covered.has(name)) continue;
      const column = columns.get(name)!;
      const isForeign = table.foreignKeys.some((fk) => fk.columns.includes(name));
      const values = isForeign || column.autoIncrement ? null : enumerableValues(column);
      if (!values) return [];
      parts.push({ column: name, values });
    }
    return [{ columns: set, parts }];
  });
}

function enumerableValues(column: ColumnDef): unknown[] | null {
  if (column.isArray) return null;
  if (column.enumValues) return column.enumValues;
  if (column.kind === "boolean") return [false, true];
  if (column.kind === "integer" && column.min !== undefined && column.max !== undefined && column.max - column.min < MAX_ENUMERABLE) {
    return Array.from({ length: column.max - column.min + 1 }, (_, i) => column.min! + i);
  }
  return null;
}

/** Most rows a table can hold before a unique constraint runs out of values. */
function capacity(plan: TablePlan, counts: Map<string, number>): number {
  let limit = Infinity;
  for (const domain of finiteDomains(plan)) {
    const size = domain.parts.reduce((n, part) => n * ("fk" in part ? (counts.get(part.fk.refTable) ?? 0) : part.values.length), 1);
    limit = Math.min(limit, size);
  }
  for (const set of uniqueSets(plan.table)) {
    if (set.length !== 1) continue;
    const column = plan.columns.get(set[0])!;
    if (column.kind === "integer" && column.max !== undefined) limit = Math.min(limit, column.max - Math.max(column.min ?? 1, 1) + 1);
    if (column.kind === "string" && column.maxLength !== undefined && column.maxLength <= 3 && !column.enumValues) limit = Math.min(limit, 36 ** column.maxLength);
    const deferredFk = plan.deferred.find((fk) => fk.columns.length === 1 && fk.columns[0] === set[0]);
    if (deferredFk && !column.nullable) limit = Math.min(limit, counts.get(deferredFk.refTable) ?? Infinity);
  }
  return limit;
}

const DEPTH_WEIGHTS = [1, 3, 8, 16];

/** Splits a total row budget: tables further down the foreign key chain get more, as in real databases. */
export function allocateRows(
  plans: TablePlan[],
  total: number,
  explicit: Record<string, number>
): { counts: Map<string, number>; warnings: string[] } {
  const warnings: string[] = [];
  const depth = new Map<string, number>();
  for (const { table, deferred } of plans) {
    const parents = table.foreignKeys.filter((fk) => fk.refTable !== table.name && !deferred.includes(fk));
    depth.set(table.name, parents.length === 0 ? 0 : 1 + Math.max(...parents.map((fk) => depth.get(fk.refTable)!)));
  }
  const weight = (plan: TablePlan): number => DEPTH_WEIGHTS[Math.min(depth.get(plan.table.name)!, DEPTH_WEIGHTS.length - 1)];

  const free = plans.filter((p) => explicit[p.table.name] === undefined);
  const counts = new Map(plans.map((p) => [p.table.name, explicit[p.table.name] ?? 1]));
  const sum = (): number => [...counts.values()].reduce((a, b) => a + b, 0);
  const full = new Set<TablePlan>();

  // Each pass hands out what's left; tables that hit a unique limit drop out and the rest absorb their share.
  for (let pass = 0; pass < 20 && sum() < total; pass++) {
    const open = free.filter((p) => !full.has(p));
    if (open.length === 0) break;
    const remaining = total - sum();
    const weights = open.reduce((n, p) => n + weight(p), 0);
    for (const plan of open) counts.set(plan.table.name, counts.get(plan.table.name)! + Math.floor((remaining * weight(plan)) / weights));
    const heaviest = open.reduce((a, b) => (weight(b) >= weight(a) ? b : a));
    counts.set(heaviest.table.name, counts.get(heaviest.table.name)! + total - sum());
    for (const plan of plans) {
      const limit = capacity(plan, counts);
      if (counts.get(plan.table.name)! > limit) {
        counts.set(plan.table.name, limit);
        if (free.includes(plan)) full.add(plan);
      }
    }
  }
  for (const plan of plans) {
    const limit = capacity(plan, counts);
    const wanted = counts.get(plan.table.name)!;
    if (wanted > limit) counts.set(plan.table.name, limit);
    const asked = explicit[plan.table.name];
    if (asked !== undefined && counts.get(plan.table.name)! < asked) {
      warnings.push(`${plan.table.name}: a unique constraint allows only ${counts.get(plan.table.name)} of the ${asked} rows requested`);
    }
  }
  if (free.length > 0 && sum() < total) warnings.push(`Unique constraints limit this schema to ${sum()} of the ${total} rows requested`);
  return { counts, warnings };
}
