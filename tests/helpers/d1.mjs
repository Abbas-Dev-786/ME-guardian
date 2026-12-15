import { readdirSync, readFileSync } from "node:fs";
import { getPlatformProxy } from "wrangler";

// Shared real-D1 test helper. Each call starts an in-memory local D1 through
// Wrangler (the same engine as `wrangler dev`), applies the repository SQL
// migrations in order, and disposes the proxy when the test ends.
const databases = {
  identity: {
    config: "web/wrangler.jsonc",
    binding: "GUARDIAN_IDENTITY_DB",
    migrations: "web/migrations",
  },
  jobs: {
    config: "web/cloudflare/payment-jobs-wrangler.jsonc",
    binding: "GUARDIAN_JOBS_DB",
    migrations: "web/migrations-jobs",
  },
};

function statements(sql) {
  const withoutComments = sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  return withoutComments
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter(Boolean);
}

export async function applyMigrations(db, directory, { only } = {}) {
  const root = new URL(`../../${directory}/`, import.meta.url);
  const names = readdirSync(root)
    .filter((name) => name.endsWith(".sql"))
    .filter((name) => !only || only.includes(name))
    .sort();
  for (const name of names) {
    for (const statement of statements(
      readFileSync(new URL(name, root), "utf8"),
    ))
      await db.prepare(statement).run();
  }
  return names;
}

export async function openTestD1(
  t,
  { database = "identity", only, migrate = true } = {},
) {
  const target = databases[database];
  if (!target) throw new Error(`Unknown test database: ${database}`);
  const proxy = await getPlatformProxy({
    configPath: target.config,
    persist: false,
    remoteBindings: false,
    envFiles: [],
  });
  t?.after(() => proxy.dispose());
  const db = proxy.env[target.binding];
  if (migrate) await applyMigrations(db, target.migrations, { only });
  return { db, env: proxy.env, proxy };
}
