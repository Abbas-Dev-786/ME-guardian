import { readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";

// Turns a prepared release stage into a staging deployment in the same
// Cloudflare account. Run it after scripts/prepare-cloudflare-release.mjs.
// Every Worker and database gets a staging name, so nothing here can reach a
// production Worker, database or secret. The arena is left out of staging.
//
//   node scripts/prepare-cloudflare-staging.mjs <stage> <identity-db-id> <jobs-db-id>
const stage = await realpath(process.argv[2] || "");
const temporaryRoot = await realpath(tmpdir());
if (
  !stage.startsWith(temporaryRoot + sep) ||
  !basename(stage).startsWith("guardian-cloudflare-stage-")
)
  throw new Error("A verified isolated Cloudflare stage is required");
const [identityDb, jobsDb] = process.argv.slice(3);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
if (!uuid.test(identityDb || "") || !uuid.test(jobsDb || ""))
  throw new Error("Pass the staging identity and jobs D1 database IDs");

export const stagingNames = {
  "guardian-verifier": "guardian-verifier-staging",
  "guardian-phase3-identity": "guardian-identity-staging",
  "guardian-payment-signer": "guardian-payment-signer-staging",
  "guardian-payment-relayer": "guardian-payment-relayer-staging",
  "guardian-payment-jobs": "guardian-payment-jobs-staging",
  "guardian-ops": "guardian-ops-staging",
};
const origin = "https://guardian-verifier-staging.abbasbhp787.workers.dev";
const files = {
  app: join(stage, "web", "wrangler.jsonc"),
  identity: join(stage, "web", "cloudflare", "identity-wrangler.jsonc"),
  signer: join(stage, "web", "cloudflare", "payment-signer-wrangler.jsonc"),
  relayer: join(stage, "web", "cloudflare", "payment-relayer-wrangler.jsonc"),
  jobs: join(stage, "web", "cloudflare", "payment-jobs-wrangler.jsonc"),
  ops: join(stage, "web", "cloudflare", "ops-wrangler.jsonc"),
};
const configs = {};
for (const [key, path] of Object.entries(files)) {
  // The release script writes plain JSON; the identity file may still be JSONC.
  const text = await readFile(path, "utf8");
  configs[key] = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1"));
}

for (const config of Object.values(configs)) {
  const name = stagingNames[config.name];
  if (!name) throw new Error(`Unexpected Worker name ${config.name}`);
  config.name = name;
  for (const database of config.d1_databases || []) {
    if (database.binding === "GUARDIAN_IDENTITY_DB") {
      database.database_name = "guardian-identity-staging";
      database.database_id = identityDb;
    } else if (database.binding === "GUARDIAN_JOBS_DB") {
      database.database_name = "guardian-jobs-staging";
      database.database_id = jobsDb;
    } else throw new Error(`Unexpected D1 binding ${database.binding}`);
  }
}

const app = configs.app;
app.vars = Object.fromEntries(
  Object.entries(app.vars).filter(
    ([key]) =>
      !key.startsWith("GUARDIAN_ARENA_") &&
      key !== "NEXT_PUBLIC_TURNSTILE_SITE_KEY",
  ),
);
app.vars.GUARDIAN_ORIGIN = origin;
app.services = app.services
  .filter((service) => !service.binding.startsWith("GUARDIAN_ARENA_"))
  .map((service) => {
    const name = stagingNames[service.service];
    if (!name) throw new Error(`Unexpected service ${service.service}`);
    return { ...service, service: name };
  });
app.workers_dev = true;

configs.ops.vars = {
  ...configs.ops.vars,
  GUARDIAN_ALERT_LABEL: "Guardian staging",
  // Ten relays at the staging cost ceiling below (7e9 wei).
  GUARDIAN_ALERT_RELAYER_MIN_WEI: "70000000000",
};
// The production canaries identify production data and origin. Staging must
// use its own canaries once they exist, rather than probing production.
for (const key of [
  "GUARDIAN_VERIFY_ORIGIN",
  "GUARDIAN_VERIFY_HEALTH_TX",
  "GUARDIAN_VERIFY_HEALTH_VAULT",
])
  delete configs.ops.vars[key];
configs.ops.services = configs.ops.services.map((service) => {
  const name = stagingNames[service.service];
  if (!name) throw new Error(`Unexpected service ${service.service}`);
  return { ...service, service: name };
});

// D4 relayer limits. A payment held for owner review used 457,589 gas, so the
// gas limit leaves room for it; the cost ceiling is the gas limit times the
// fee ceiling, and the tenant budget still allows ten relays per day.
configs.relayer.vars = {
  ...configs.relayer.vars,
  GUARDIAN_RELAYER_GAS_LIMIT: "700000",
  GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI: "10000",
  GUARDIAN_RELAYER_MAX_COST_WEI: "7000000000",
  GUARDIAN_RELAYER_TENANT_DAILY_WEI: "70000000000",
  GUARDIAN_RELAYER_GLOBAL_DAILY_WEI: "1000000000000",
};

// Refuse to continue if any production name or database is still referenced.
const production = [
  "4d589fca-e905-49e0-8c6c-97adc318eccb",
  "5fd2528d-3fdc-4006-bf57-b187ac37234e",
  ...Object.keys(stagingNames).map((name) => `"${name}"`),
];
for (const [key, config] of Object.entries(configs)) {
  const text = JSON.stringify(config);
  for (const value of production)
    if (text.includes(value))
      throw new Error(`${key} still references production (${value})`);
  await writeFile(files[key], JSON.stringify(config, null, 2) + "\n");
}
console.log(`Staging configuration written for ${origin}`);
