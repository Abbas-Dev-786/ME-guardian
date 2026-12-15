import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createPublicClient, getAddress, http } from "viem";
import { deploymentFromEnvironment } from "../web/server/verification/deployment.mjs";
import { readMandate } from "../web/server/verification/mandate.mjs";
import passportAbi from "../web/shared/abi/AgentPassportRegistry.json" with { type: "json" };
import identityAbi from "../web/shared/abi/IdentityAttestationRegistry.json" with { type: "json" };
import { createGatewayD1 } from "../web/server/d1/gateway-client.mjs";

// This file contains public configuration only. Private observation evidence is
// checked locally and is never copied into the output.
export async function preparePublicConfig({ manifest, settings, db, client }) {
  const chainId = Number(settings.EXPECTED_EVM_CHAIN_ID);
  const deployment = deploymentFromEnvironment(
    JSON.stringify(manifest),
    chainId,
  );
  const owner = getAddress(manifest.owner);
  const row = await db
    .prepare(
      "SELECT setting_value FROM guardian_owner_settings WHERE lower(owner_address)=lower(?) AND setting_key='active_agent_id'",
    )
    .bind(owner)
    .first();
  if (!/^[1-9][0-9]{0,77}$/.test(row?.setting_value || ""))
    throw new Error("Active agent is unavailable");
  const agentId = BigInt(row.setting_value);
  const mandate = await client.readContract({
    address: deployment.passportRegistry,
    abi: passportAbi,
    functionName: "getMandate",
    args: [agentId],
  });
  const claim = await client.readContract({
    address: deployment.identityRegistry,
    abi: identityAbi,
    functionName: "getClaim",
    args: [mandate.claimHash],
  });
  const observationRow = await db
    .prepare(
      "SELECT checked_at, evidence_digest, private_evidence FROM identity_observations WHERE lower(address)=lower(?) AND lower(replace(evidence_digest,'0x',''))=lower(?) ORDER BY checked_at DESC LIMIT 1",
    )
    .bind(owner, claim.evidenceDigest.slice(2))
    .first();
  if (
    !observationRow ||
    createHash("sha256")
      .update(observationRow.private_evidence)
      .digest("hex") !== claim.evidenceDigest.slice(2).toLowerCase()
  )
    throw new Error("Matching identity observation is unavailable");
  const observation = {
    status: "associated",
    address: owner,
    evidenceDigest: claim.evidenceDigest,
    checkedAt: observationRow.checked_at,
  };
  const verified = await readMandate(client, deployment, agentId, observation);
  if (
    verified.owner.toLowerCase() !== owner.toLowerCase() ||
    verified.authorization !== "Active" ||
    !verified.observation ||
    verified.enrollment.issuerId.toLowerCase() !==
      manifest.issuer?.id?.toLowerCase()
  )
    throw new Error("Active verified mandate is required");
  return {
    GUARDIAN_DEPLOYMENT_JSON: JSON.stringify(manifest),
    GUARDIAN_EXPECTED_OWNER: owner,
    GUARDIAN_AGENT_ID: agentId.toString(),
    GUARDIAN_AGENT_SIGNER_ADDRESS: getAddress(verified.agentSigner),
    GUARDIAN_ISSUER_ID: verified.enrollment.issuerId,
    GUARDIAN_IDENTITY_OBSERVATION_JSON: JSON.stringify(observation),
  };
}

async function main() {
  const manifest = JSON.parse(
    await readFile("deployments/live-me.json", "utf8"),
  );
  const config = JSON.parse(await readFile("web/wrangler.jsonc", "utf8"));
  // Reads the local D1 service; start it first with npm run guardian:d1.
  if (!process.env.GUARDIAN_D1_IDENTITY_TOKEN)
    throw new Error("GUARDIAN_D1_IDENTITY_TOKEN is required");
  const db = createGatewayD1({
    url: process.env.GUARDIAN_D1_URL || "http://127.0.0.1:4320",
    token: process.env.GUARDIAN_D1_IDENTITY_TOKEN,
    database: "identity",
  });
  const client = createPublicClient({
    transport: http(config.vars.EVM_RPC_URL, {
      timeout: 20000,
      retryCount: 2,
    }),
  });
  const values = await preparePublicConfig({
    manifest,
    settings: config.vars,
    db,
    client,
  });
  await writeFile(
    ".guardian/cloudflare-public-config.json",
    JSON.stringify(values, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.log("Verified public Cloudflare configuration prepared.");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch(() => {
    console.error(
      "Public configuration preparation failed; verify the active mandate and local observation.",
    );
    process.exitCode = 1;
  });
}
