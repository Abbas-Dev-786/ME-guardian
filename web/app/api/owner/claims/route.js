import "server-only"
import { encodeFunctionData, getAddress, isAddress } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import {
  AccessError,
  accessResponse,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
  sessionWallet,
} from "@/server/vaults/access.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import { claimThroughIdentityService } from "@/server/identity/cloudflare-lookup.mjs"
import { consumeWalletBudget } from "@/server/identity/lookup-budget.mjs"
import { mandatesForAccess } from "@/server/payments/cloudflare-owner-route.mjs"
import {
  MandateConflict,
  requireEnrollmentAllowed,
} from "@/server/vaults/mandates.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// The agent signer a mandate is enrolled for.
async function agentSignerFor({ tenant, body, env, owner, issuer }) {
  let address
  if (tenant.source === "legacy") {
    address = getAddress(env.GUARDIAN_AGENT_SIGNER_ADDRESS)
    if (body?.agentSigner && getAddress(body.agentSigner) !== address)
      throw new Error("The legacy vault uses its configured agent signer")
    const signer = await env.GUARDIAN_SIGNER.fetch("https://signer/address", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${env.GUARDIAN_SIGNER_SERVICE_TOKEN || ""}`,
      },
      body: "{}",
    }).then(async (response) => {
      if (!response.ok) throw new Error("Signer service unavailable")
      return response.json()
    })
    if (getAddress(signer.address) !== address)
      throw new Error("Configured agent address does not match signer service")
  } else {
    if (!isAddress(body?.agentSigner || "", { strict: false }))
      throw new Error("An agent signer address is required")
    address = getAddress(body.agentSigner)
  }
  if (address === owner || address === issuer)
    throw new Error("Agent signer must be distinct from owner and issuer")
  return address
}

async function readBody(request) {
  if (request.headers.get("origin") !== loadConfig().origin)
    throw new Error("Origin rejected")
  if (!request.body) throw new Error("Missing request body")
  const reader = request.body.getReader()
  const chunks = []
  let length = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.byteLength
    if (length > 2048) {
      await reader.cancel()
      throw new Error("Request too large")
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

export async function POST(request) {
  let db
  try {
    const config = loadConfig()
    const opened = await openOwnerState()
    db = opened.db
    requireOrigin(request, config, { write: true })
    if (!(await sessionWallet(request, opened.env.GUARDIAN_IDENTITY_DB)))
      return Response.json(
        { error: "Owner session required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      )
    const body = await readBody(request)
    const { owner, deployment, client, tenant, platform } =
      await authorizeVaultAccess({
        request,
        state: opened,
        config,
        vault: requestedVault(request, body?.vault),
      })
    const replacesAgentId =
      body?.replacesAgentId === undefined || body.replacesAgentId === ""
        ? 0n
        : typeof body.replacesAgentId === "string" &&
            /^\d{1,78}$/.test(body.replacesAgentId)
          ? BigInt(body.replacesAgentId)
          : -1n
    if (replacesAgentId < 0n) throw new Error("Invalid replacement mandate ID")
    // One active mandate per vault: a new enrollment either is the first, or
    // replaces exactly the active one (revoked in the same transaction).
    const access = {
      owner,
      vault: deployment.vault,
      deployment,
      client,
      tenant,
      platform,
    }
    const { mandates } = await mandatesForAccess(
      opened.env.GUARDIAN_IDENTITY_DB,
      config,
      access
    )
    requireEnrollmentAllowed(
      mandates,
      replacesAgentId === 0n ? null : replacesAgentId.toString()
    )
    // Each claim runs an ME ID lookup, which can cost money. Charge this
    // wallet's own budget so one tenant cannot use up the shared limit.
    if (!(await consumeWalletBudget(opened.env.GUARDIAN_IDENTITY_DB, owner)))
      return Response.json(
        { error: "Too many identity checks. Try again in a minute." },
        { status: 429, headers: { "Cache-Control": "no-store" } }
      )
    // The identity Worker alone holds the issuer key. It checks this wallet's
    // vault on chain, runs the ME ID lookup and signs; nothing here can sign.
    const signed = await claimThroughIdentityService(
      opened.env.GUARDIAN_ME_IDENTITY,
      {
        owner,
        vault: deployment.vault,
        network: config.identityNetwork,
        layer: config.identityLayer,
      },
      opened.env.GUARDIAN_IDENTITY_SERVICE_TOKEN
    )
    const { observation, signature } = signed
    const { privateEvidence } = observation
    if (
      getAddress(signed.claim.owner) !== owner ||
      getAddress(signed.deployment.vault) !== deployment.vault ||
      getAddress(signed.deployment.identityRegistry) !==
        deployment.identityRegistry
    )
      throw new Error("Signed claim does not match this owner and vault")
    await db
      .prepare(
        "INSERT INTO identity_observations (address, checked_at, evidence_digest, private_evidence) VALUES (?, ?, ?, ?)"
      )
      .run(
        owner,
        observation.checkedAt,
        String(observation.evidenceDigest).replace(/^0x/i, "").toLowerCase(),
        JSON.stringify(privateEvidence)
      )
    const claim = {
      ...signed.claim,
      epoch: BigInt(signed.claim.epoch),
      checkedAt: BigInt(signed.claim.checkedAt),
      issuedAt: BigInt(signed.claim.issuedAt),
      expiresAt: BigInt(signed.claim.expiresAt),
      nonce: BigInt(signed.claim.nonce),
    }
    const chainNow = BigInt(signed.chainTime)
    const issuerAddress = getAddress(signed.issuer)
    // A tenant brings its own signer (D2). Only the legacy vault uses the
    // hosted signer service and its configured address.
    const agentAddress = await agentSignerFor({
      tenant,
      body,
      env: opened.env,
      owner,
      issuer: issuerAddress,
    })
    // The owner chooses how long the mandate lasts: 1 to 30 days, 7 by default.
    const mandateDays =
      body?.mandateDays === undefined ? 7 : Number(body.mandateDays)
    if (!Number.isInteger(mandateDays) || mandateDays < 1 || mandateDays > 30)
      throw new Error("Mandate length must be 1 to 30 days")
    const mandateExpiry = chainNow + BigInt(mandateDays) * 86400n
    const args = [
      deployment.vault,
      agentAddress,
      mandateExpiry,
      replacesAgentId,
      claim,
      signature,
    ]
    await client.simulateContract({
      address: deployment.passportRegistry,
      abi: passportAbi,
      functionName: "enroll",
      args,
      account: owner,
    })
    const data = encodeFunctionData({
      abi: passportAbi,
      functionName: "enroll",
      args,
    })
    return Response.json(
      {
        transaction: {
          chainId: config.chainId,
          to: deployment.passportRegistry,
          value: "0x0",
          data,
        },
        vault: deployment.vault,
        passportRegistry: deployment.passportRegistry,
        agentSigner: agentAddress,
        issuer: issuerAddress,
        replacesAgentId: replacesAgentId.toString(),
        claim: {
          owner: claim.owner,
          claimType: claim.claimType,
          issuerId: claim.issuerId,
          epoch: claim.epoch.toString(),
          checkedAt: claim.checkedAt.toString(),
          issuedAt: claim.issuedAt.toString(),
          expiresAt: claim.expiresAt.toString(),
          nonce: claim.nonce.toString(),
          evidenceDigest: claim.evidenceDigest,
        },
        observation: {
          checkedAt: observation.checkedAt,
          method: observation.method,
          network: observation.network,
          layer: observation.layer,
        },
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    if (error instanceof AccessError) return accessResponse(error)
    if (error instanceof MandateConflict)
      return Response.json(
        { error: error.message, activeMandates: error.mandates },
        { status: 409, headers: { "Cache-Control": "no-store" } }
      )
    return Response.json(
      {
        error:
          "Enrollment could not be prepared. Refresh the identity observation and check the configured issuer and agent roles.",
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    )
  } finally {
    db?.close()
  }
}
