import { readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";

// Write only public values into an existing isolated stage. Cloudflare secrets
// are provisioned separately and must never be passed to this script.
const stage = await realpath(process.argv[2] || "");
const temporaryRoot = await realpath(tmpdir());
if (
  !stage.startsWith(temporaryRoot + sep) ||
  !basename(stage).startsWith("guardian-cloudflare-stage-")
)
  throw new Error("A verified isolated Cloudflare stage is required");
const publicConfig = JSON.parse(
  await readFile(
    process.env.GUARDIAN_PUBLIC_CONFIG_PATH ||
      ".guardian/cloudflare-public-config.json",
    "utf8",
  ),
);
// A multi-user release carries a platform manifest and no pinned owner: each
// wallet reaches the vaults it owns, checked on chain. A release without one
// keeps the single-owner configuration.
const multiTenant = typeof publicConfig.GUARDIAN_PLATFORM_JSON === "string";
const keys = [
  "GUARDIAN_DEPLOYMENT_JSON",
  // The app keeps it for the arena deployment routes; owner routes ignore it.
  "GUARDIAN_EXPECTED_OWNER",
  "GUARDIAN_AGENT_ID",
  "GUARDIAN_AGENT_SIGNER_ADDRESS",
  "GUARDIAN_ISSUER_ID",
  "GUARDIAN_IDENTITY_OBSERVATION_JSON",
];
if (
  keys.some(
    (key) => typeof publicConfig[key] !== "string" || !publicConfig[key],
  )
)
  throw new Error("Public configuration is incomplete");
const numeric = (key, minimum, maximum) => {
  const value = process.env[key];
  if (
    !/^\d{1,30}$/.test(value || "") ||
    BigInt(value) < minimum ||
    BigInt(value) > maximum
  )
    throw new Error(`${key} is missing or out of range`);
  return value;
};
const amount = numeric(
  "GUARDIAN_PAYMENT_MAX_BASE_UNITS",
  1n,
  (1n << 256n) - 1n,
);
const gas = numeric("GUARDIAN_RELAYER_GAS_LIMIT", 21000n, 1500000n);
const daily = numeric("GUARDIAN_PAYMENT_OPERATIONS_PER_UTC_DAY", 1n, 100n);
const appPath = join(stage, "web", "wrangler.jsonc");
const signerPath = join(
  stage,
  "web",
  "cloudflare",
  "payment-signer-wrangler.jsonc",
);
const relayerPath = join(
  stage,
  "web",
  "cloudflare",
  "payment-relayer-wrangler.jsonc",
);
const identityPath = join(
  stage,
  "web",
  "cloudflare",
  "identity-wrangler.jsonc",
);
const monitorPath = join(stage, "web", "cloudflare", "monitor-wrangler.jsonc");
const jobsPath = join(
  stage,
  "web",
  "cloudflare",
  "payment-jobs-wrangler.jsonc",
);
const qualification = JSON.parse(
  await readFile("evidence/model/groq-qualification.json", "utf8"),
);
if (
  qualification.status !== "PASS" ||
  typeof qualification.modelId !== "string" ||
  !/^[\w./-]{1,100}$/.test(qualification.modelId)
)
  throw new Error("A passing Groq qualification with a model ID is required");
function parseConfig(source) {
  let output = "",
    quoted = false,
    escaped = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
      output += char;
    } else if (char === "," && /^\s*[}\]]/.test(source.slice(index + 1)))
      continue;
    else output += char;
  }
  return JSON.parse(output);
}
const [app, signer, relayer, jobs, identity, monitor] = await Promise.all(
  [appPath, signerPath, relayerPath, jobsPath, identityPath, monitorPath].map(
    async (path) => parseConfig(await readFile(path, "utf8")),
  ),
);
app.vars = {
  ...app.vars,
  ...Object.fromEntries(keys.map((key) => [key, publicConfig[key]])),
  GUARDIAN_PAYMENT_MAX_BASE_UNITS: amount,
  GUARDIAN_PAYMENT_OPERATIONS_PER_UTC_DAY: daily,
};
const shared = {
  EXPECTED_EVM_CHAIN_ID: app.vars.EXPECTED_EVM_CHAIN_ID,
  EVM_RPC_URL: app.vars.EVM_RPC_URL,
  ...(multiTenant
    ? { GUARDIAN_PLATFORM_JSON: publicConfig.GUARDIAN_PLATFORM_JSON }
    : { GUARDIAN_EXPECTED_OWNER: publicConfig.GUARDIAN_EXPECTED_OWNER }),
  GUARDIAN_DEPLOYMENT_JSON: publicConfig.GUARDIAN_DEPLOYMENT_JSON,
};
if (multiTenant)
  app.vars.GUARDIAN_PLATFORM_JSON = publicConfig.GUARDIAN_PLATFORM_JSON;
signer.vars = {
  ...shared,
  GUARDIAN_AGENT_ID: publicConfig.GUARDIAN_AGENT_ID,
  GUARDIAN_PAYMENT_MAX_BASE_UNITS: amount,
};
relayer.vars = { ...shared, GUARDIAN_RELAYER_GAS_LIMIT: gas };
jobs.vars = {
  EXPECTED_EVM_CHAIN_ID: shared.EXPECTED_EVM_CHAIN_ID,
  ...(multiTenant
    ? {}
    : { GUARDIAN_EXPECTED_OWNER: shared.GUARDIAN_EXPECTED_OWNER }),
  GUARDIAN_DEPLOYMENT_JSON: shared.GUARDIAN_DEPLOYMENT_JSON,
  GUARDIAN_MODEL_ID: qualification.modelId,
};
// The identity Worker signs claims, so it needs the chain and platform it checks
// them against. Its issuer key is a secret and is provisioned separately.
if (multiTenant)
  identity.vars = {
    ...identity.vars,
    EXPECTED_EVM_CHAIN_ID: shared.EXPECTED_EVM_CHAIN_ID,
    EVM_RPC_URL: shared.EVM_RPC_URL,
    GUARDIAN_PLATFORM_JSON: publicConfig.GUARDIAN_PLATFORM_JSON,
    GUARDIAN_DEPLOYMENT_JSON: publicConfig.GUARDIAN_DEPLOYMENT_JSON,
    GUARDIAN_ISSUER_ID: publicConfig.GUARDIAN_ISSUER_ID,
  };
// The monitor reads the same platform and deployment the payment Workers use.
monitor.vars = {
  ...monitor.vars,
  EXPECTED_EVM_CHAIN_ID: shared.EXPECTED_EVM_CHAIN_ID,
  EVM_RPC_URL: shared.EVM_RPC_URL,
  GUARDIAN_DEPLOYMENT_JSON: publicConfig.GUARDIAN_DEPLOYMENT_JSON,
  ...(multiTenant
    ? { GUARDIAN_PLATFORM_JSON: publicConfig.GUARDIAN_PLATFORM_JSON }
    : {}),
};
for (const [path, config] of [
  [appPath, app],
  [monitorPath, monitor],
  [identityPath, identity],
  [signerPath, signer],
  [relayerPath, relayer],
  [jobsPath, jobs],
])
  await writeFile(path, JSON.stringify(config, null, 2) + "\n");
console.log(
  "Public release settings prepared in the isolated stage. No secrets were copied.",
);
