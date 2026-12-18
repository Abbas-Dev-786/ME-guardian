import { readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";

let appRoot = join(process.cwd(), "web");
if (process.argv[2]) {
  const stage = await realpath(process.argv[2]);
  const temporaryRoot = await realpath(tmpdir());
  if (
    !stage.startsWith(temporaryRoot + sep) ||
    !basename(stage).startsWith("guardian-cloudflare-stage-")
  )
    throw new Error("Use a verified isolated Cloudflare stage");
  appRoot = join(stage, "web");
}

const endpoint =
  process.env.GUARDIAN_ARENA_DEPLOYMENT_ENDPOINT ||
  "https://guardian-verifier.abbasbhp787.workers.dev/api/arena/deployment";
const response = await fetch(endpoint, {
  headers: { accept: "application/json" },
});
const ownerAcceptance = process.argv.includes("--owner-acceptance");
const result = await response.json();
if (
  !response.ok ||
  result.deployment?.status !== "ready-for-bounded-live-acceptance"
)
  throw new Error(
    "A D1-verified arena deployment and bounded vault setup are required",
  );

function parseJsonc(source) {
  let output = "";
  let quoted = false;
  let escaped = false;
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
    } else if (char === "," && /^\s*[}\]]/.test(source.slice(index + 1))) {
      continue;
    } else {
      output += char;
    }
  }
  return JSON.parse(output);
}

const appPath = join(appRoot, "wrangler.jsonc");
const signerPath = join(
  appRoot,
  "cloudflare/arena-payment-signer-wrangler.jsonc",
);
const jobsPath = join(appRoot, "cloudflare/payment-jobs-wrangler.jsonc");
const relayerPath = join(
  appRoot,
  "cloudflare/arena-payment-relayer-wrangler.jsonc",
);
const reconcilerPath = join(
  appRoot,
  "cloudflare/arena-reconciler-wrangler.jsonc",
);
const identityPath = join(appRoot, "cloudflare/arena-identity-wrangler.jsonc");
const publicConfig = JSON.parse(
  await readFile(".guardian/cloudflare-public-config.json", "utf8"),
);
const [app, jobs, signer, relayer, reconciler, identity] = await Promise.all(
  [
    appPath,
    jobsPath,
    signerPath,
    relayerPath,
    reconcilerPath,
    identityPath,
  ].map(async (path) => parseJsonc(await readFile(path, "utf8"))),
);
const deployment = result.deployment;
const owner = deployment.owner;
const arenaDeployment = JSON.stringify({
  chainId: deployment.chainId,
  owner,
  identityRegistry: deployment.identityRegistry,
  passportRegistry: deployment.passportRegistry,
  vault: deployment.vault,
  confirmations: deployment.confirmations,
});
const productionDeployment = JSON.parse(publicConfig.GUARDIAN_DEPLOYMENT_JSON);
if (
  productionDeployment.chainId !== deployment.chainId ||
  productionDeployment.vault.toLowerCase() === deployment.vault.toLowerCase() ||
  app.vars.EXPECTED_EVM_CHAIN_ID !== String(deployment.chainId) ||
  publicConfig.GUARDIAN_EXPECTED_OWNER?.toLowerCase() !== owner.toLowerCase()
)
  throw new Error(
    "Production separation or configured arena owner check failed",
  );

const limit = (key) => {
  const value = app.vars[key];
  if (!/^\d{1,30}$/.test(value || ""))
    throw new Error(`Missing reviewed numeric setting: ${key}`);
  return value;
};
const arenaVars = {
  GUARDIAN_ARENA_CHAIN_ID: String(deployment.chainId),
  GUARDIAN_ARENA_RPC_URL: app.vars.EVM_RPC_URL,
  GUARDIAN_ARENA_DEPLOYMENT_JSON: arenaDeployment,
  GUARDIAN_ARENA_OWNER: owner,
  GUARDIAN_ARENA_AGENT_ID: String(deployment.agentId),
  GUARDIAN_ARENA_AGENT_SIGNER: deployment.agentSignerAddress,
  GUARDIAN_ARENA_RELAYER_ADDRESS: deployment.relayerAddress,
  GUARDIAN_ARENA_PAYEE_ID: deployment.setup.payeeId,
  GUARDIAN_ARENA_PAYEE_ADDRESS: deployment.setup.payeeAddress,
  GUARDIAN_ARENA_MAX_PAYMENT_BASE_UNITS:
    deployment.setup.limits.maxPaymentBaseUnits,
  GUARDIAN_ARENA_MAX_OUTFLOW_BASE_UNITS:
    deployment.setup.limits.maxOutflowBaseUnits,
  GUARDIAN_ARENA_GAS_LIMIT: limit("GUARDIAN_ARENA_GAS_LIMIT"),
  GUARDIAN_ARENA_MAX_FEE_PER_GAS_WEI: limit(
    "GUARDIAN_ARENA_MAX_FEE_PER_GAS_WEI",
  ),
  GUARDIAN_ARENA_MAX_GAS_WEI_PER_SUBMISSION: limit(
    "GUARDIAN_ARENA_MAX_GAS_WEI_PER_SUBMISSION",
  ),
  GUARDIAN_ARENA_MAX_GAS_WEI_PER_UTC_DAY: limit(
    "GUARDIAN_ARENA_MAX_GAS_WEI_PER_UTC_DAY",
  ),
  GUARDIAN_ARENA_LIVE_RELEASE_ENABLED: String(ownerAcceptance),
  GUARDIAN_ARENA_ACCEPTANCE_ENABLED: String(ownerAcceptance),
  GUARDIAN_ARENA_PUBLIC_RELEASE_ENABLED: "false",
};
app.vars = { ...app.vars, ...arenaVars };
jobs.vars = {
  ...jobs.vars,
  GUARDIAN_ARENA_PAYEE_ID: deployment.setup.payeeId,
  GUARDIAN_ARENA_CURRENCY_LABEL: deployment.asset.symbol,
  GUARDIAN_ARENA_ASSET_DECIMALS: String(deployment.asset.decimals),
};

const workerVars = {
  EXPECTED_EVM_CHAIN_ID: String(deployment.chainId),
  EVM_RPC_URL: app.vars.EVM_RPC_URL,
  GUARDIAN_EXPECTED_OWNER: owner,
  GUARDIAN_DEPLOYMENT_JSON: arenaDeployment,
  GUARDIAN_ARENA_DEPLOYMENT_JSON: arenaDeployment,
  GUARDIAN_PRODUCTION_DEPLOYMENT_JSON: publicConfig.GUARDIAN_DEPLOYMENT_JSON,
  GUARDIAN_ARENA_OWNER: owner,
  GUARDIAN_ARENA_AGENT_ID: String(deployment.agentId),
  GUARDIAN_ARENA_AGENT_SIGNER: deployment.agentSignerAddress,
  GUARDIAN_ARENA_RELAYER_ADDRESS: deployment.relayerAddress,
  GUARDIAN_ARENA_PAYEE_ID: deployment.setup.payeeId,
  GUARDIAN_ARENA_PAYEE_ADDRESS: deployment.setup.payeeAddress,
  GUARDIAN_ARENA_MAX_PAYMENT_BASE_UNITS:
    deployment.setup.limits.maxPaymentBaseUnits,
  GUARDIAN_ARENA_MAX_OUTFLOW_BASE_UNITS:
    deployment.setup.limits.maxOutflowBaseUnits,
  GUARDIAN_ARENA_GAS_LIMIT: arenaVars.GUARDIAN_ARENA_GAS_LIMIT,
  GUARDIAN_ARENA_MAX_FEE_PER_GAS_WEI:
    arenaVars.GUARDIAN_ARENA_MAX_FEE_PER_GAS_WEI,
  GUARDIAN_ARENA_MAX_GAS_WEI_PER_SUBMISSION:
    arenaVars.GUARDIAN_ARENA_MAX_GAS_WEI_PER_SUBMISSION,
  GUARDIAN_ARENA_MAX_GAS_WEI_PER_UTC_DAY:
    arenaVars.GUARDIAN_ARENA_MAX_GAS_WEI_PER_UTC_DAY,
  GUARDIAN_ARENA_LIVE_RELEASE_ENABLED: String(ownerAcceptance),
  GUARDIAN_EXPECTED_RELAYER_ADDRESS: deployment.relayerAddress,
  GUARDIAN_AGENT_ID: String(deployment.agentId),
  GUARDIAN_PAYMENT_MAX_BASE_UNITS: deployment.setup.limits.maxPaymentBaseUnits,
  GUARDIAN_RELAYER_GAS_LIMIT: arenaVars.GUARDIAN_ARENA_GAS_LIMIT,
  GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI:
    arenaVars.GUARDIAN_ARENA_MAX_FEE_PER_GAS_WEI,
  GUARDIAN_RELAYER_MAX_COST_WEI:
    arenaVars.GUARDIAN_ARENA_MAX_GAS_WEI_PER_SUBMISSION,
};
signer.vars = { ...signer.vars, ...workerVars };
relayer.vars = { ...relayer.vars, ...workerVars };
reconciler.vars = {
  ...reconciler.vars,
  GUARDIAN_ARENA_CHAIN_ID: String(deployment.chainId),
  GUARDIAN_ARENA_RPC_URL: app.vars.EVM_RPC_URL,
  GUARDIAN_ARENA_OWNER: owner,
  GUARDIAN_ARENA_DEPLOYMENT_JSON: arenaDeployment,
  GUARDIAN_ARENA_CONFIRMATIONS: String(deployment.confirmations),
};

// The arena identity Worker holds the arena issuer key and signs only for this
// owner, against this deployment's identity registry.
if (
  deployment.issuerAddress?.toLowerCase() !==
  app.vars.GUARDIAN_ARENA_ISSUER_ADDRESS?.toLowerCase()
)
  throw new Error("Recorded arena issuer differs from the app configuration");
identity.vars = {
  ...identity.vars,
  EXPECTED_EVM_CHAIN_ID: String(deployment.chainId),
  EVM_RPC_URL: app.vars.EVM_RPC_URL,
  GUARDIAN_EXPECTED_OWNER: owner,
  GUARDIAN_ARENA_ISSUER_ADDRESS: app.vars.GUARDIAN_ARENA_ISSUER_ADDRESS,
  GUARDIAN_ARENA_DEPLOYMENT_JSON: arenaDeployment,
};

for (const [path, config] of [
  [appPath, app],
  [jobsPath, jobs],
  [signerPath, signer],
  [relayerPath, relayer],
  [reconcilerPath, reconciler],
  [identityPath, identity],
])
  await writeFile(path, JSON.stringify(config, null, 2) + "\n");

console.log(
  ownerAcceptance
    ? "Owner-only arena acceptance settings prepared for app, jobs, signer, relayer, reconciler, and arena identity. Public release remains disabled; no secrets were read or changed."
    : "Arena-only public settings prepared for app, jobs, signer, relayer, reconciler, and arena identity. Live release remains disabled; no secrets were read or changed.",
);
