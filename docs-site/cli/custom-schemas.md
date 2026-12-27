# Custom Schemas

`generate --schema` fills **your** tables instead of the built-in store. It reads your schema, works out a load order, and generates rows that satisfy its keys and constraints.

```bash
eco-faker inspect ./schema.sql
eco-faker generate --schema ./schema.sql --rows 100000 --seed 42 --format sql -o seed.sql
```

`eco-faker` and `my-eco-gen` are the same command.

## Where a schema can come from

| Source | Example |
|---|---|
| SQL file (Postgres, MySQL, SQLite, including `pg_dump` and `mysqldump` output) | `./schema.sql` |
| JSON Schema or OpenAPI/Swagger, JSON or YAML, file or URL | `./openapi.yaml` |
| Live Postgres (needs `npm install pg`) | `postgres://user:pass@localhost/app` |
| Live MySQL (needs `npm install mysql2`) | `mysql://user:pass@localhost/app` |
| SQLite database file (needs Node 22.13+) | `./app.db` |

Databases are only read. The dialect of a `.sql` file is detected from its syntax; set it with `--schema-dialect` if the guess is wrong.

Using Prisma? Export SQL first: `npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script > schema.sql`

## What is guaranteed

Every run is checked against the schema before anything is written. If a constraint is broken, the command fails and writes nothing.

- **Foreign keys**, including composite, self-referencing and circular ones.
- **Primary keys and unique constraints**, including unique indexes and join tables.
- **`NOT NULL`, enums and lengths.**
- **`CHECK` constraints** that use comparisons, `IN`, `BETWEEN`, `LIKE`, regular expressions, arithmetic, and `length`, `lower`, `upper`, `trim`, `abs` or `coalesce`. Anything else produces a warning.
- **Time order:** a row is never created before the rows it references, for columns such as `created_at`.

Not covered: triggers, exclusion constraints, and rules that exist only in your application code.

Values are chosen from column names and types, so `email`, `country_code` and `unit_price` look right. Emails always use reserved `example.com`, `.org` and `.net` addresses.

## Row counts

`--rows` is the total across all tables. Tables further down the foreign key chain get more rows. Set exact counts with `--table-rows`:

```bash
eco-faker generate --schema ./schema.sql --rows 50000 --table-rows tenants=5,users=200
```

If a unique constraint can't fit the number you asked for, you get as many rows as it allows and a warning.

## Same seed, same bytes

The same schema, options and `--seed` always give identical output, on any day, because dates are relative to a fixed 2026-01-01. Change that with `--reference-date`.

The built-in store works differently: its dates are relative to the current time, so it needs both flags to be repeatable:

```bash
eco-faker generate --rows 100000 --seed 42 --reference-date 2026-01-01 --format sql -o store.sql
```

## Column rules

Override individual columns with a YAML or JSON file passed to `--rules`:

```yaml
users.role: { values: [member, admin], weights: [95, 5] }
users.deleted_at: { nullRate: 0.99 }
products.price: { min: 5, max: 80 }
tenants.name: { faker: company.name }
```

`faker` takes any [Faker](https://fakerjs.dev/api/) method that works without arguments.

## Output

| Format | Result |
|---|---|
| `--format sql` | One transaction of batched inserts. Postgres sequences are moved past the generated ids |
| `--format json` | One object with an array per table |
| `--format csv` | A directory with one file per table |
| `--stream` | One JSON object per line on stdout |

Use `-o -` to pipe straight into a database:

```bash
eco-faker generate --schema ./schema.sql --rows 10000 --format sql -o - | psql "$DATABASE_URL"
```

`--dialect mysql` writes for a different database than the schema came from. `--with-ddl` also writes `CREATE TABLE` statements with types, keys and enums, but not other `CHECK`s or defaults.

If your schema has a circular foreign key with no nullable column, the data is consistent but the database will only accept it with deferred or disabled constraints. You'll get a warning.

## JSON Schema and OpenAPI

Schemas with an `id` become entities. A `customerId` property is linked to `Customer`, and a property that refers to another entity holds that same entity, not an unrelated random one.

## In tests

```ts
import { generateFromSchema, loadSchema, toObject } from "eco-faker";

const schema = await loadSchema("./schema.sql");
const { users, orders } = toObject(generateFromSchema(schema, { rows: 200, seed: 1 }));
```

## In CI

The [`seed-database` action](https://github.com/Hung1510/Eco-Faker/tree/main/.github/actions/seed-database) can read the schema from the database your migrations just created: set `schema: database`.

## inspect

```bash
eco-faker inspect ./schema.sql                    # tables, constraints, load order, warnings
eco-faker inspect ./schema.sql --format mermaid   # entity-relationship diagram
eco-faker inspect ./schema.sql --format json
```
