import type { Faker } from "@faker-js/faker";
import type { Rng } from "../rng.js";
import { singular, splitWords } from "./naming.js";
import { columnFromSchema, columnsFromObject, flatten } from "./parse-json-schema.js";
import type { ColumnDef, Row } from "./types.js";

export interface ValueContext {
  faker: Faker;
  rng: Rng;
  /** When this row "happened": never earlier than the rows it references. */
  rowTime: number;
  now: number;
  document?: Record<string, unknown>;
}

const DAY = 86_400_000;

export const isoDateTime = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const isoDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function makeValue(column: ColumnDef, tableName: string, row: Row, ctx: ValueContext, depth = 0): unknown {
  if (!column.isArray) return makeScalar(column, tableName, row, ctx, depth);
  return Array.from({ length: ctx.rng.int(1, 3) }, () => makeScalar(column, tableName, {}, ctx, depth));
}

function makeScalar(column: ColumnDef, tableName: string, row: Row, ctx: ValueContext, depth: number): unknown {
  const { rng, faker } = ctx;
  if (column.enumValues && column.enumValues.length > 0) return rng.pick(column.enumValues);
  switch (column.kind) {
    case "integer":
      return isTemporalName(column.name) ? Math.floor(makeTime(column.name, ctx) / 1000) : makeInteger(column, rng, ctx.now);
    case "decimal":
    case "float":
      return makeDecimal(column, rng);
    case "boolean":
      return rng.chance(/delete|disabled|banned|blocked|archived|suspended/i.test(column.name) ? 0.1 : 0.6);
    case "string":
      return makeString(column, tableName, row, ctx);
    case "uuid":
      return makeUuid(rng);
    case "date":
      return isoDate(makeTime(column.name, ctx));
    case "time":
      return `${two(rng.int(0, 23))}:${two(rng.int(0, 59))}:${two(rng.int(0, 59))}${ctx.document ? "Z" : ""}`;
    case "timestamp":
      return isoDateTime(makeTime(column.name, ctx));
    case "interval":
      return `${rng.int(1, 30)} days`;
    case "json":
      return column.jsonSchema ? makeFromJsonSchema(column.jsonSchema, column.name, ctx, depth) : makeJsonBlob(ctx);
    case "binary":
      return hex(rng, Math.min(column.maxLength ?? 16, 32));
    case "inet":
      return faker.internet.ipv4();
    case "vector":
      return `[${Array.from({ length: column.maxLength ?? 3 }, () => rng.float(-1, 1, 4)).join(",")}]`;
    case "enum":
    case "unknown":
      return null;
  }
}

const two = (n: number): string => String(n).padStart(2, "0");

/** Lowercase hex, two characters per byte. */
function hex(rng: Rng, bytes: number): string {
  let out = "";
  for (let i = 0; i < bytes; i++) out += rng.int(0, 255).toString(16).padStart(2, "0");
  return out;
}

export function makeUuid(rng: Rng): string {
  const h = hex(rng, 16);
  const variant = ((Number.parseInt(h[16], 16) & 3) | 8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20)}`;
}

// --- numbers ---------------------------------------------------------------

const INTEGER_RANGES: [RegExp, number, number][] = [
  [/quantity|qty/, 1, 10],
  [/(^|_)age$/, 18, 90],
  [/rating|stars/, 1, 5],
  [/score/, 0, 100],
  [/percent|pct/, 0, 100],
  [/cents|price|amount|total/, 100, 50_000],
  [/stock|inventory/, 0, 500],
  [/position|priority|sort|rank|line_number|line_no|level/, 1, 20],
  [/duration|seconds|minutes/, 1, 3600],
  [/count|views|likes/, 0, 1000],
  [/size|bytes/, 100, 5_000_000],
  [/port$/, 1024, 65_535],
];

const DECIMAL_RANGES: [RegExp, number, number][] = [
  [/(^|_)lat(itude)?$/, -90, 90],
  [/(^|_)(lng|lon|longitude)$/, -180, 180],
  [/rating|stars/, 1, 5],
  [/tax_rate|discount_rate|ratio|probability|confidence/, 0, 1],
  [/percent|pct|rate/, 0, 100],
  [/weight/, 0.1, 50],
  [/tax|shipping|fee|discount/, 0, 50],
  [/salary/, 30_000, 200_000],
  [/price|cost|amount|total|balance/, 5, 500],
];

function numericRange(column: ColumnDef, ranges: [RegExp, number, number][], fallbackHigh: number): [number, number] {
  const name = splitWords(column.name).join("_");
  const hinted = ranges.find(([pattern]) => pattern.test(name));
  let [low, high] = hinted ? [hinted[1], hinted[2]] : [0, fallbackHigh];
  const span = high - low;
  // Keep the realistic range where it fits the declared bounds; otherwise the bounds win.
  if (column.min !== undefined && low < column.min) [low, high] = [column.min, Math.max(high, column.min + span)];
  if (column.max !== undefined && high > column.max) [low, high] = [Math.max(Math.min(low, column.max), column.min ?? Math.min(low, column.max)), column.max];
  if (column.precision !== undefined) {
    const limit = 10 ** (column.precision - (column.scale ?? 0)) - 10 ** -(column.scale ?? 0);
    high = Math.min(high, limit);
    low = Math.max(Math.min(low, high), -limit);
  }
  return [low, high];
}

function makeInteger(column: ColumnDef, rng: Rng, now: number): number {
  if (/(^|_)year$/i.test(column.name) || column.rawType.toUpperCase() === "YEAR") {
    const year = new Date(now).getUTCFullYear();
    const [oldest, newest] = /birth/i.test(column.name) ? [80, 18] : [20, 0];
    return clamp(rng.int(year - oldest, year - newest), column);
  }
  const [low, high] = numericRange(column, INTEGER_RANGES, 10_000);
  const step = column.multipleOf ?? 1;
  return rng.int(Math.ceil(low / step), Math.floor(high / step)) * step;
}

function makeDecimal(column: ColumnDef, rng: Rng): number {
  const [low, high] = numericRange(column, DECIMAL_RANGES, 1000);
  const isCoordinate = /lat|lng|lon/i.test(column.name);
  const digits = Math.min(column.scale ?? (isCoordinate ? 6 : 2), 6);
  if (column.multipleOf) {
    const steps = rng.int(Math.ceil(low / column.multipleOf), Math.floor(high / column.multipleOf));
    return Number((steps * column.multipleOf).toFixed(10));
  }
  return clamp(rng.float(low, high, digits), column);
}

function clamp(value: number, column: ColumnDef): number {
  return Math.min(Math.max(value, column.min ?? -Infinity), column.max ?? Infinity);
}

// --- dates -----------------------------------------------------------------

export function isTemporalName(name: string): boolean {
  const words = splitWords(name);
  return words.length > 1 && ["at", "date", "timestamp"].includes(words[words.length - 1]);
}

/** Events that usually haven't happened, so their column is usually NULL. */
export function isRareEvent(name: string): boolean {
  return /delet|cancel|archiv|refund|revok|suspend|banned/i.test(name);
}

function makeTime(name: string, ctx: ValueContext): number {
  const { rng, rowTime, now } = ctx;
  const key = splitWords(name).join("_");
  const later = rowTime + rng.next() * Math.max(now - rowTime, 0);
  if (/birth|dob/.test(key)) return now - rng.int(18 * 365, 80 * 365) * DAY;
  if (/expir|due|until|valid_to|deadline|next|renew|scheduled|(^|_)ends?(_|$)/.test(key)) return rowTime + rng.int(1, 60) * DAY;
  if (/creat|insert|regist|signup|joined|placed|ordered|start|begin|from|issued|hired|^date$|^timestamp$/.test(key)) return rowTime;
  return later;
}

// --- strings ---------------------------------------------------------------

type StringMaker = (ctx: ValueContext, row: Row, tableName: string) => string;

const PERSON_TABLES = /user|customer|person|people|employee|author|member|contact|student|teacher|patient|doctor|driver|guest|staff|profile|account/;
const COMPANY_TABLES = /compan|organi[sz]ation|(^|_)org|vendor|supplier|client|merchant|brand|manufacturer|tenant/;
const PRODUCT_TABLES = /product|item|sku/;

/** First match wins, so specific names come before the words they contain. */
const STRING_MAKERS: [RegExp, StringMaker][] = [
  [/e_?mail/, emailFor],
  [/first_name|given_name|(^|_)fname$/, ({ faker }) => faker.person.firstName()],
  [/last_name|surname|family_name|(^|_)lname$/, ({ faker }) => faker.person.lastName()],
  [/user_?name|login|(^|_)handle$|nickname/, ({ faker, rng }) => `${faker.person.firstName()}${rng.int(1, 9999)}`.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")],
  [/password|passwd|secret|token|api_key|hash|digest|checksum|signature/, ({ rng }) => hex(rng, 32)],
  [/phone|mobile|(^|_)fax/, ({ rng }) => `+1555${String(rng.int(0, 9_999_999)).padStart(7, "0")}`],
  [/country_code|country_iso/, ({ faker }) => faker.location.countryCode()],
  [/country/, ({ faker }) => faker.location.country()],
  [/currency/, ({ rng }) => rng.pick(["USD", "EUR", "GBP", "JPY", "VND", "SGD", "AUD"])],
  [/(^|_)(locale|language|lang)$/, ({ rng }) => rng.pick(["en", "vi", "fr", "de", "ja", "es"])],
  [/time_?zone|(^|_)tz$/, ({ rng }) => rng.pick(["UTC", "Asia/Ho_Chi_Minh", "Europe/London", "America/New_York"])],
  [/zip|postal|postcode/, ({ faker }) => faker.location.zipCode("#####")],
  [/(^|_)city$|town/, ({ faker }) => faker.location.city()],
  [/(^|_)(state|province|region)$/, ({ faker }) => faker.location.state()],
  [/ip_?address|(^|_)ip$/, ({ faker }) => faker.internet.ipv4()],
  [/user_agent/, () => "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"],
  [/address|street/, ({ faker }) => faker.location.streetAddress()],
  [/(image|avatar|photo|picture|logo|thumbnail)/, ({ rng }) => `https://cdn.example.com/${hex(rng, 6)}.png`],
  [/url|uri|website|link|homepage/, ({ faker }) => `https://example.com/${faker.helpers.slugify(faker.word.words(2)).toLowerCase()}`],
  [/slug/, ({ faker, rng }) => `${faker.helpers.slugify(faker.word.words(2)).toLowerCase()}-${rng.int(1, 9999)}`],
  [/colou?r/, ({ faker }) => faker.color.human()],
  [/sku|barcode|serial/, ({ rng }) => `${letters(rng, 3)}-${rng.int(10_000, 99_999)}`],
  [/tracking|reference|(^|_)(code|number|no|ref)$/, ({ rng }) => `${letters(rng, 2)}${rng.int(100_000, 999_999)}`],
  [/company|organi[sz]ation|employer/, ({ faker }) => faker.company.name()],
  [/job|occupation|(^|_)position$/, ({ faker }) => faker.person.jobTitle()],
  [/department/, ({ faker }) => faker.commerce.department()],
  [/(^|_)status$/, ({ rng }) => rng.pick(["active", "pending", "inactive"])],
  [/(^|_)role$/, ({ rng }) => rng.pick(["member", "editor", "admin"])],
  [/gender|(^|_)sex$/, ({ rng }) => rng.pick(["female", "male"])],
  [/mime|content_type/, ({ rng }) => rng.pick(["image/png", "application/pdf", "text/plain"])],
  [/file_?name|(^|_)file$|(^|_)path$/, ({ faker, rng }) => `${faker.word.noun()}-${rng.int(1, 999)}.pdf`],
  [/description|body|content|bio|message|comment|review|notes?$|text|summary/, ({ faker }) => faker.lorem.sentences({ min: 1, max: 3 })],
  [/title|subject|headline/, ({ faker }) => capitalize(faker.lorem.words({ min: 3, max: 6 }))],
  [/(^|_)(full|display|customer|contact|author)_name$/, ({ faker }) => faker.person.fullName()],
  [/(^|_)(name|label)$/, nameFor],
];

function nameFor({ faker }: ValueContext, _row: Row, tableName: string): string {
  const table = splitWords(tableName).join("_");
  if (PERSON_TABLES.test(table)) return faker.person.fullName();
  if (PRODUCT_TABLES.test(table) && !/categor|type|tag/.test(table)) return faker.commerce.productName();
  if (COMPANY_TABLES.test(table)) return faker.company.name();
  if (/countr/.test(table)) return faker.location.country();
  if (/cit(y|ies)/.test(table)) return faker.location.city();
  return faker.word.words({ count: { min: 1, max: 2 } }).split(" ").map(capitalize).join(" ");
}

/** Reserved example domains only, so generated addresses can never reach a real inbox. */
function emailFor({ faker, rng }: ValueContext, row: Row, tableName: string): string {
  const named = (pattern: RegExp): string | undefined => {
    const key = Object.keys(row).find((k) => pattern.test(k) && typeof row[k] === "string");
    return key && (row[key] as string);
  };
  const isPerson = PERSON_TABLES.test(splitWords(tableName).join("_"));
  const full = named(/^(full|display)_?name$/i) ?? (isPerson ? named(/^name$/i) : undefined);
  const first = named(/^first_?name$/i) ?? faker.person.firstName();
  const last = named(/^last_?name$/i) ?? faker.person.lastName();
  const local = (full?.trim().replace(/\s+/g, ".") ?? `${first}.${last}`).normalize("NFKD").replace(/[^\w.]/g, "").replace(/\.{2,}|^\.|\.$/g, "").toLowerCase();
  const name = local.length > 1 ? local : "user";
  return `${name}${rng.int(1, 9999)}@example.${rng.pick(["com", "org", "net"])}`;
}

const FORMAT_MAKERS: Record<string, StringMaker> = {
  email: emailFor,
  uri: ({ rng }) => `https://example.com/${hex(rng, 4)}`,
  url: ({ rng }) => `https://example.com/${hex(rng, 4)}`,
  hostname: ({ faker }) => `${faker.internet.domainWord()}.example.com`,
  ipv6: ({ faker }) => faker.internet.ipv6(),
  byte: ({ rng }) => btoa(hex(rng, 6)),
};

export function makeString(column: ColumnDef, tableName: string, row: Row, ctx: ValueContext): string {
  if (column.pattern) return ctx.faker.helpers.fromRegExp(column.pattern.replace(/^\^|\$$/g, ""));
  if (column.format && FORMAT_MAKERS[column.format]) return FORMAT_MAKERS[column.format](ctx, row, tableName);
  if (isTemporalName(column.name)) return isoDateTime(makeTime(column.name, ctx));
  const name = splitWords(column.name).join("_");
  // Very short columns hold codes, whatever they are called.
  const tooShortForText = column.maxLength !== undefined && column.maxLength <= 3;
  if (!tooShortForText || /country|currency|lang|locale/.test(name)) {
    const maker = STRING_MAKERS.find(([pattern]) => pattern.test(name))?.[1];
    if (maker) return fitLength(maker(ctx, row, tableName), column, ctx.rng);
  }
  if (tooShortForText) return letters(ctx.rng, column.maxLength!);
  if (name === "id" || name.endsWith("_id")) return fitLength(makeUuid(ctx.rng).replace(/-/g, ""), column, ctx.rng);
  return fitLength(ctx.faker.word.words({ count: { min: 1, max: 3 } }), column, ctx.rng);
}

function fitLength(value: string, column: ColumnDef, rng: Rng): string {
  let out = value;
  if (column.maxLength !== undefined && out.length > column.maxLength) {
    const at = out.indexOf("@");
    // Shorten the local part of an address, never its domain.
    out = at > 0 && out.length - at < column.maxLength ? out.slice(0, column.maxLength - (out.length - at)) + out.slice(at) : out.slice(0, column.maxLength).trim();
  }
  while (column.minLength !== undefined && out.length < column.minLength) out += letters(rng, 1).toLowerCase();
  return out;
}

function letters(rng: Rng, count: number): string {
  return Array.from({ length: count }, () => String.fromCharCode(65 + rng.int(0, 25))).join("");
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The nth value of a column when random draws keep colliding; null if the type has no useful sequence. */
export function sequentialValue(column: ColumnDef, n: number, base: unknown): unknown {
  if (column.enumValues || column.pattern || column.isArray) return null;
  switch (column.kind) {
    case "integer": {
      const value = Math.max(column.min ?? 1, 1) + n * (column.multipleOf ?? 1);
      return column.max !== undefined && value > column.max ? null : value;
    }
    case "decimal":
    case "float": {
      const value = Number(((column.min ?? 0) + (n + 1) * 10 ** -(column.scale ?? 2)).toFixed(column.scale ?? 2));
      return column.max !== undefined && value > column.max ? null : value;
    }
    case "date":
      return isoDate(Date.UTC(1970, 0, 1) + n * DAY);
    case "string": {
      const suffix = n.toString(36).toUpperCase();
      const text = String(base ?? "");
      if (column.maxLength !== undefined && suffix.length > column.maxLength) return null;
      const at = column.format === "email" || /mail/i.test(column.name) ? text.indexOf("@") : -1;
      const [head, tail] = at > 0 ? [text.slice(0, at), text.slice(at)] : [text, ""];
      const joiner = tail || column.maxLength === undefined || column.maxLength > 8 ? (tail ? "." : "-") : "";
      const room = (column.maxLength ?? Infinity) - suffix.length - joiner.length - tail.length;
      if (room <= 0) return suffix.padStart(column.minLength ?? 0, "0");
      return head.slice(0, room) + joiner + (tail ? suffix.toLowerCase() : suffix) + tail;
    }
    default:
      return null;
  }
}

// --- nested JSON -----------------------------------------------------------

const MAX_JSON_DEPTH = 4;

function makeJsonBlob({ faker, rng }: ValueContext): Record<string, unknown> {
  return { source: rng.pick(["web", "mobile", "api"]), tag: faker.word.noun(), version: rng.int(1, 5) };
}

function makeFromJsonSchema(schema: Record<string, unknown>, name: string, ctx: ValueContext, depth: number): unknown {
  if (depth > 20) throw new Error(`${name}: schema requires itself without end, so no finite value exists`);
  const document = ctx.document ?? {};
  const flat = flatten(schema, document);
  if (flat.default !== undefined && depth >= MAX_JSON_DEPTH) return flat.default;
  const options = (flat.oneOf ?? flat.anyOf) as Record<string, unknown>[] | undefined;
  if (options && options.length > 0) {
    const { oneOf: _oneOf, anyOf: _anyOf, ...shared } = flat;
    return makeFromJsonSchema(flatten({ allOf: [shared, ctx.rng.pick(options)] }, document), name, ctx, depth + 1);
  }
  const type = Array.isArray(flat.type) ? flat.type.find((t) => t !== "null") : flat.type;
  if (type === "array" || flat.items) {
    const min = (flat.minItems as number | undefined) ?? 0;
    const max = Math.max(min, Math.min((flat.maxItems as number | undefined) ?? Math.max(min, 3), min + 3));
    const count = depth >= MAX_JSON_DEPTH ? min : ctx.rng.int(Math.min(Math.max(min, 1), max), max);
    const items = Array.from({ length: count }, () => makeFromJsonSchema((flat.items ?? {}) as Record<string, unknown>, name, ctx, depth + 1));
    return flat.uniqueItems ? [...new Map(items.map((i) => [JSON.stringify(i), i])).values()] : items;
  }
  if (type === "object" || flat.properties) {
    const out: Row = {};
    for (const column of columnsFromObject(flat, document, new Set())) {
      if (column.optional && (depth >= MAX_JSON_DEPTH || ctx.rng.chance(0.2))) continue;
      out[column.name] = column.nullable && ctx.rng.chance(0.1) ? null : makeValue(column, name, out, ctx, depth + 1);
    }
    return out;
  }
  if (type === undefined && !flat.enum && !("const" in flat)) return makeJsonBlob(ctx);
  return makeValue(columnFromSchema(singular(name), flat, document, new Set(), false), name, {}, ctx, depth + 1);
}
