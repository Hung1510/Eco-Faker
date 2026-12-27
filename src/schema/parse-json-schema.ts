import { splitWords, singular } from "./naming.js";
import type { ColumnDef, DatabaseSchema, TableDef } from "./types.js";

type JsonSchema = Record<string, unknown>;

const KIND_BY_FORMAT: Record<string, ColumnDef["kind"]> = {
  "date-time": "timestamp",
  date: "date",
  time: "time",
  uuid: "uuid",
  ipv4: "inet",
};

/** Accepts a JSON Schema document, an OpenAPI 3.x document or a Swagger 2.0 document. */
export function parseJsonSchema(document: JsonSchema): DatabaseSchema {
  const isOpenApi = "openapi" in document || "swagger" in document;
  const warnings: string[] = [];
  const definitions = collectDefinitions(document);
  if (!isOpenApi && isObjectSchema(flatten(document, document))) {
    definitions.set(typeof document.title === "string" ? document.title.replace(/\W+/g, "_") : "root", document);
  }

  const objects = [...definitions].filter(([, schema]) => isObjectSchema(flatten(schema, document)));
  if (objects.length === 0) throw new Error("No object schemas found (looked in components.schemas, definitions, $defs and the document root)");

  // API specs mix entities with request bodies, errors and page wrappers; only entities have an identity.
  const withId = objects.filter(([name, schema]) => findIdProperty(name, flatten(schema, document)) !== null);
  const bases = inheritedOnly(document);
  const concrete = withId.filter(([name]) => !bases.has(name));
  const entities = concrete.length > 0 ? concrete : withId.length > 0 ? withId : objects;
  const skipped = objects.filter((entry) => !entities.includes(entry)).map(([name]) => name);
  if (skipped.length > 0) warnings.push(`Skipped schemas with no id property, or only used as a base: ${skipped.join(", ")}`);

  const names = new Set(entities.map(([name]) => name));
  const tables: TableDef[] = entities.map(([name, schema]) => {
    const flat = flatten(schema, document);
    const id = findIdProperty(name, flat);
    return {
      name,
      path: [name],
      columns: columnsFromObject(flat, document, names),
      primaryKey: id ? [id] : [],
      uniques: [],
      foreignKeys: [],
      checks: [],
    };
  });
  for (const table of tables) {
    const id = table.columns.find((c) => c.name === table.primaryKey[0]);
    if (id) id.nullable = id.optional = false;
  }
  for (const table of tables) inferForeignKeys(table, tables);

  return { source: isOpenApi ? "openapi" : "json-schema", dialect: "postgres", tables, warnings, document };
}

function collectDefinitions(document: JsonSchema): Map<string, JsonSchema> {
  const components = document.components as JsonSchema | undefined;
  const found = new Map<string, JsonSchema>();
  for (const group of [components?.schemas, document.definitions, document.$defs]) {
    for (const [name, schema] of Object.entries((group ?? {}) as Record<string, JsonSchema>)) found.set(name, schema);
  }
  return found;
}

/** Schemas that only ever appear as one part of an allOf: abstract bases, not entities. */
function inheritedOnly(document: JsonSchema): Set<string> {
  const inherited = new Set<string>();
  const direct = new Set<string>();
  const walk = (node: unknown, isPart: boolean): void => {
    if (Array.isArray(node)) node.forEach((item) => walk(item, isPart));
    else if (node !== null && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (key === "$ref" && typeof value === "string") (isPart ? inherited : direct).add(value.split("/").pop()!);
        else walk(value, key === "allOf" && Array.isArray(value) && value.length > 1);
      }
    }
  };
  walk(document, false);
  return new Set([...inherited].filter((name) => !direct.has(name)));
}

function isObjectSchema(schema: JsonSchema): boolean {
  return schema.properties !== undefined && Object.keys(schema.properties as object).length > 0;
}

function findIdProperty(entity: string, schema: JsonSchema): string | null {
  const properties = Object.keys((schema.properties ?? {}) as object);
  const own = [...splitWords(entity), "id"].join("_");
  return properties.find((p) => /^_?id$/i.test(p)) ?? properties.find((p) => splitWords(p).join("_") === own) ?? null;
}

/** `userId` / `user_id` points at User when that entity exists and its id has the same type. */
function inferForeignKeys(table: TableDef, tables: TableDef[]): void {
  for (const column of table.columns) {
    const words = splitWords(column.name);
    if (words.length < 2 || words[words.length - 1] !== "id" || table.primaryKey.includes(column.name)) continue;
    const target = words.slice(0, -1).map(singular).join("_");
    const parent = tables.find((t) => splitWords(t.name).map(singular).join("_") === target);
    const parentId = parent?.columns.find((c) => c.name === parent.primaryKey[0]);
    if (parent && parentId && parentId.kind === column.kind) {
      table.foreignKeys.push({ columns: [column.name], refTable: parent.name, refColumns: [parentId.name] });
    }
  }
}

export function columnsFromObject(flat: JsonSchema, document: JsonSchema, entities: Set<string>): ColumnDef[] {
  const required = new Set((flat.required ?? []) as string[]);
  return Object.entries((flat.properties ?? {}) as Record<string, JsonSchema>).map(([name, schema]) =>
    columnFromSchema(name, schema, document, entities, !required.has(name))
  );
}

export function columnFromSchema(name: string, original: JsonSchema, document: JsonSchema, entities: Set<string>, optional: boolean): ColumnDef {
  const { schema, nullable } = unwrapNullable(original, document);
  const entity = referencedEntity(schema, entities);
  const flat = flatten(schema, document);
  const isNullable = nullable || flat.nullable === true || (Array.isArray(flat.type) && flat.type.includes("null"));
  const type = Array.isArray(flat.type) ? flat.type.find((t) => t !== "null") : flat.type;
  const column: ColumnDef = { name, kind: "json", rawType: describe(flat, type), nullable: isNullable, optional, jsonSchema: flat };

  if (entity) return { ...column, rawType: entity, embed: { table: entity, many: false } };
  if ("const" in flat) return { ...column, kind: "enum", enumValues: [flat.const as string] };
  if (Array.isArray(flat.enum)) {
    return { ...column, kind: "enum", enumValues: flat.enum.filter((v) => v !== null) as string[] };
  }
  switch (type) {
    case "string":
      column.kind = KIND_BY_FORMAT[flat.format as string] ?? "string";
      column.format = flat.format as string | undefined;
      column.pattern = flat.pattern as string | undefined;
      column.minLength = flat.minLength as number | undefined;
      column.maxLength = flat.maxLength as number | undefined;
      break;
    case "integer":
    case "number": {
      column.kind = type === "integer" ? "integer" : "float";
      const step = type === "integer" ? 1 : 0.01;
      column.min = bound(flat.minimum, flat.exclusiveMinimum, step, Math.max);
      column.max = bound(flat.maximum, flat.exclusiveMaximum, -step, Math.min);
      column.multipleOf = flat.multipleOf as number | undefined;
      break;
    }
    case "boolean":
      column.kind = "boolean";
      break;
    case "array": {
      const itemEntity = referencedEntity((flat.items ?? {}) as JsonSchema, entities);
      if (itemEntity) return { ...column, rawType: `${itemEntity}[]`, embed: { table: itemEntity, many: true } };
      break;
    }
  }
  return column;
}

/** exclusiveMinimum is a flag in OpenAPI 3.0 and the bound itself in JSON Schema 2019+/OpenAPI 3.1. */
function bound(inclusive: unknown, exclusive: unknown, step: number, tighter: (a: number, b: number) => number): number | undefined {
  const base = typeof inclusive === "number" ? (exclusive === true ? inclusive + step : inclusive) : undefined;
  if (typeof exclusive !== "number") return base;
  return base === undefined ? exclusive + step : tighter(base, exclusive + step);
}

function describe(flat: JsonSchema, type: unknown): string {
  if (Array.isArray(flat.enum)) return "enum";
  return [type ?? "any", flat.format].filter(Boolean).join(":");
}

/** Resolves $ref and merges allOf, so callers only ever see one flat schema. */
export function flatten(schema: JsonSchema, document: JsonSchema, seen: Set<string> = new Set()): JsonSchema {
  let result: JsonSchema = schema;
  if (typeof schema.$ref === "string") {
    if (seen.has(schema.$ref)) return {};
    const { $ref, ...siblings } = schema;
    result = { ...flatten(resolveRef($ref as string, document), document, new Set(seen).add($ref as string)), ...siblings };
  }
  if (Array.isArray(result.allOf)) {
    const { allOf, ...own } = result;
    const parts = [...(allOf as JsonSchema[]).map((part) => flatten(part, document, seen)), own];
    result = Object.assign({}, ...parts);
    const properties = Object.assign({}, ...parts.map((p) => p.properties ?? {}));
    if (Object.keys(properties).length > 0) result.properties = properties;
    result.required = [...new Set(parts.flatMap((p) => (p.required ?? []) as string[]))];
    delete result.allOf;
  }
  return result;
}

export function resolveRef(ref: string, document: JsonSchema): JsonSchema {
  if (!ref.startsWith("#")) throw new Error(`Only local $refs are supported, got "${ref}". Bundle the document into one file first.`);
  let node: unknown = document;
  for (const part of ref.slice(1).split("/").filter(Boolean)) {
    node = (node as JsonSchema | undefined)?.[decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  if (node === undefined) throw new Error(`Broken $ref "${ref}": nothing at that path`);
  return node as JsonSchema;
}

function unwrapNullable(schema: JsonSchema, document: JsonSchema): { schema: JsonSchema; nullable: boolean } {
  for (const key of ["anyOf", "oneOf"]) {
    const options = schema[key] as JsonSchema[] | undefined;
    if (!Array.isArray(options)) continue;
    const rest = options.filter((o) => flatten(o, document).type !== "null");
    if (rest.length < options.length) return { schema: rest.length === 1 ? rest[0] : { ...schema, [key]: rest }, nullable: true };
  }
  return { schema, nullable: false };
}

function referencedEntity(schema: JsonSchema, entities: Set<string>): string | null {
  const refs = [schema.$ref, ...(Array.isArray(schema.allOf) && schema.allOf.length === 1 ? [(schema.allOf[0] as JsonSchema).$ref] : [])];
  const name = refs.find((r): r is string => typeof r === "string")?.split("/").pop();
  return name !== undefined && entities.has(name) ? name : null;
}
