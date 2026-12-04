// Creates (or brings up to date) the tracking tables in Postgres: server/sql/tracking.sql, in one transaction.
// Safe to run again: every statement is "if not exists". What the tables hold: docs/DATA.md → "Postgres".
//
//   npm run db:migrate                          schema saltline_dev (a local run's numbers)
//   npm run db:migrate -- --schema saltline     the deployed game's schema
//
// DATABASE_URL (or POSTGRES_URL) comes from the environment, else from .env in the folder it is run from. The URL
// holds the database password: it is never printed.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { neon } from "@neondatabase/serverless";

const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;
const here = dirname(fileURLToPath(import.meta.url));

/** tracking.sql for one schema, as separate statements (split at a semicolon that ends a line). */
export function statements(sqlText, schema) {
  if (!SCHEMA.test(schema)) throw new Error(`Not a schema name: ${schema}`);
  return sqlText
    .replaceAll("{{schema}}", schema)
    .split(/;\s*$/m)
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}

function setting(name, alt) {
  const fromEnv = (process.env[name] ?? process.env[alt] ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && (m[1] === name || m[1] === alt)) return m[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  } catch {
    // no .env
  }
  return "";
}

async function main() {
  const args = process.argv.slice(2);
  let schema = "saltline_dev";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--schema" && args[i + 1]) schema = args[++i];
    else throw new Error(`Unknown option: ${args[i]}. Use --schema <name>.`);
  }
  const url = setting("DATABASE_URL", "POSTGRES_URL");
  if (!/^postgres(ql)?:\/\/\S+$/.test(url)) throw new Error("DATABASE_URL isn't set to a postgres:// URL (in the environment or in .env).");

  const list = statements(readFileSync(resolve(here, "../server/sql/tracking.sql"), "utf8"), schema);
  const sql = neon(url);
  await sql.transaction(list.map((s) => sql.query(s)));
  const tables = await sql.query("select table_name from information_schema.tables where table_schema = $1 order by table_name", [schema]);
  console.log(`Schema ${schema}: ${list.length} statements applied. Tables: ${tables.map((t) => t.table_name).join(", ")}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // A driver error can quote the connection string; show only its kind and message without the URL.
    const msg = String(e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, "postgres://[hidden]");
    console.error(msg);
    process.exit(1);
  });
}
