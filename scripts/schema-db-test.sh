#!/usr/bin/env bash
# Loads generated data into real databases. Any constraint violation fails the load.
# Connection defaults match the CI services; override with PG_URL, MYSQL_HOST, MYSQL_PORT and MYSQL_USER.
set -euo pipefail
cd "$(dirname "$0")/.."

FIXTURES=tests/fixtures/schemas
PG_URL="${PG_URL:-postgres://postgres:${PGPASSWORD:-}@127.0.0.1:5432}"
MYSQL=(mysql -h "${MYSQL_HOST:-127.0.0.1}" -P "${MYSQL_PORT:-3306}" -u "${MYSQL_USER:-root}")
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

eco() { node dist/cli.js "$@" 2>"$TMP/log" || { cat "$TMP/log" >&2; return 1; }; }
pg() { psql "$PG_URL/$1" -v ON_ERROR_STOP=1 -q "${@:2}" >/dev/null; }
fresh_pg() { pg postgres -c 'DROP DATABASE IF EXISTS eco_test' -c 'CREATE DATABASE eco_test' 2>/dev/null; }
fresh_mysql() { "${MYSQL[@]}" -e 'DROP DATABASE IF EXISTS eco_test; CREATE DATABASE eco_test'; }
load_sqlite() {
  rm -f "$TMP/test.db"
  node --no-warnings -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA foreign_keys = ON");
    for (const file of process.argv.slice(2)) db.exec(require("node:fs").readFileSync(file, "utf8"));
    const broken = db.prepare("PRAGMA foreign_key_check").all();
    if (broken.length > 0) throw new Error(`${broken.length} broken foreign keys`);
  ' "$TMP/test.db" "$@"
}
load() { # dialect file...
  case "$1" in
    postgres) fresh_pg; for f in "${@:2}"; do pg eco_test -f "$f"; done ;;
    mysql) fresh_mysql; for f in "${@:2}"; do "${MYSQL[@]}" eco_test <"$f"; done ;;
    sqlite) load_sqlite "${@:2}" ;;
  esac
}

echo "Native schemas, 100,000 rows into the original DDL"
for pair in saas.postgres:postgres shop.mysql:mysql blog.sqlite:sqlite; do
  schema="$FIXTURES/${pair%%:*}.sql"
  eco generate --schema "$schema" --rows 100000 --seed 42 --format sql -o "$TMP/data.sql"
  load "${pair##*:}" "$schema" "$TMP/data.sql"
  echo "  ok $pair"
done

echo "Every schema into every dialect, with generated DDL"
for source in saas.postgres.sql shop.mysql.sql blog.sqlite.sql clinic.openapi.yaml; do
  for dialect in postgres mysql sqlite; do
    eco generate --schema "$FIXTURES/$source" --rows 3000 --format sql --dialect "$dialect" --with-ddl -o "$TMP/data.sql"
    load "$dialect" "$TMP/data.sql"
    echo "  ok $source -> $dialect"
  done
done

echo "Built-in store in every dialect"
for dialect in postgres mysql sqlite; do
  eco generate --users 200 --seed 1 --format sql --dialect "$dialect" -o "$TMP/store.sql" >/dev/null
  load "$dialect" "$TMP/store.sql"
  echo "  ok $dialect"
done

echo "Schemas read from live databases match the files they were created from"
load postgres "$FIXTURES/saas.postgres.sql"
load mysql "$FIXTURES/shop.mysql.sql"
load sqlite "$FIXTURES/blog.sqlite.sql"
MYSQL_URL="mysql://${MYSQL_USER:-root}:${MYSQL_PWD:-}@${MYSQL_HOST:-127.0.0.1}:${MYSQL_PORT:-3306}/eco_test?allowPublicKeyRetrieval=true"
for pair in "saas.postgres.sql|$PG_URL/eco_test" "shop.mysql.sql|$MYSQL_URL" "blog.sqlite.sql|$TMP/test.db"; do
  eco inspect "$FIXTURES/${pair%%|*}" --format json -o "$TMP/file.json"
  eco inspect "${pair#*|}" --format json -o "$TMP/live.json"
  node -e '
    const model = (file) => JSON.stringify(require(file).tables.sort((a, b) => (a.name < b.name ? -1 : 1)).map((t) => ({
      name: t.name, primaryKey: t.primaryKey, uniques: t.uniques.map(String).sort(), foreignKeys: t.foreignKeys.map((f) => JSON.stringify(f)).sort(),
      columns: t.columns.map((c) => [c.name, c.kind, c.nullable, c.maxLength, c.enumValues, c.computed]), checks: t.checks.map((c) => c.expr !== null),
    })));
    if (model(process.argv[1]) !== model(process.argv[2])) throw new Error("live schema differs from the file");
  ' "$TMP/file.json" "$TMP/live.json"
  echo "  ok ${pair%%|*}"
done
