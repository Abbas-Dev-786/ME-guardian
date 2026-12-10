import "server-only"
import { createHash, randomBytes } from "node:crypto"
import { join } from "node:path"
import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  stringToHex,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { claimTypes, ME_ID_PRESENT } from "@/shared/typed-data.mjs"
import identityAbi from "@/shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import { lookupInWorker } from "@/server/identity/worker-client.mjs"
import { signerAddress } from "@/server/payments/signer.mjs"
import { waitForClaimChainTime } from "@/server/identity/claim-chain-time.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import { lookupThroughIdentityService } from "@/server/identity/cloudflare-lookup.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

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
    const cookie = request.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)
    if (!cookie || request.headers.get("host") !== new URL(config.origin).host)
      return Response.json(
        { error: "Owner session required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      )
    const session = await db
      .prepare(
        "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
      )
      .get(createHash("sha256").update(cookie[1]).digest("hex"), Date.now())
    const expectedOwner = opened.env.GUARDIAN_EXPECTED_OWNER
    if (
      !session ||
      !expectedOwner ||
      getAddress(session.address) !== getAddress(expectedOwner)
    )
      return Response.json(
        { error: "Owner session required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      )
    const owner = getAddress(session.address)
    const body = await readBody(request)
    const replacesAgentId =
      body?.replacesAgentId === undefined || body.replacesAgentId === ""
        ? 0n
        : typeof body.replacesAgentId === "string" &&
            /^\d{1,78}$/.test(body.replacesAgentId)
          ? BigInt(body.replacesAgentId)
          : -1n
    if (replacesAgentId < 0n) throw new Error("Invalid replacement mandate ID")
    const lookupInput = {
      address: owner,
      network: config.identityNetwork,
      layer: config.identityLayer,
    }
    const observation = opened.cloudflare
      ? await lookupThroughIdentityService(
          opened.env.GUARDIAN_ME_IDENTITY,
          lookupInput,
          opened.env.GUARDIAN_IDENTITY_SERVICE_TOKEN
        )
      : await lookupInWorker(opened.root, lookupInput)
    if (observation.status !== "associated" || !observation.privateEvidence)
      throw new Error(
        "A fresh successful Guardian identity observation is required"
      )
    const checkedAtSeconds = BigInt(
      Math.floor(Date.parse(observation.checkedAt) / 1000)
    )
    if (!Number.isFinite(Number(checkedAtSeconds)))
      throw new Error("Identity observation timestamp is invalid")
    const digestHex = observation.evidenceDigest
      .replace(/^0x/i, "")
      .toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(digestHex))
      throw new Error("Identity evidence binding is invalid")
    const privateEvidence = observation.privateEvidence
    const actualDigest = createHash("sha256")
      .update(JSON.stringify(privateEvidence))
      .digest("hex")
    if (
      actualDigest !== digestHex ||
      privateEvidence.checkedAt !== observation.checkedAt
    )
      throw new Error("Identity evidence integrity check failed")
    await db
      .prepare(
        "INSERT INTO identity_observations (address, checked_at, evidence_digest, private_evidence) VALUES (?, ?, ?, ?)"
      )
      .run(
        owner,
        observation.checkedAt,
        digestHex,
        JSON.stringify(privateEvidence)
      )

    const manifest =
      opened.env.GUARDIAN_DEPLOYMENT_JSON ||
      (await import("node:fs/promises").then(({ readFile }) =>
        readFile(
          join(opened.root, "deployments", `${config.profile}.json`),
          "utf8"
        )
      ))
    const deployment = deploymentFromEnvironment(manifest, config.chainId)
    const client = createPublicClient({
      transport: http(config.rpcUrl, {
        fetchOptions: {
          headers: {
            accept: "application/json",
            "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
          },
        },
        timeout: 15000,
        retryCount: 1,
      }),
      cacheTime: 0,
    })
    if ((await client.getChainId()) !== config.chainId)
      throw new Error("Configured chain mismatch")
    const [vaultOwner, initialBlock] = await Promise.all([
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "owner",
      }),
      client.getBlock({ blockTag: "latest" }),
    ])
    if (getAddress(vaultOwner) !== owner)
      throw new Error("Wallet is not the current vault owner")
    const block = await waitForClaimChainTime(
      client,
      checkedAtSeconds,
      initialBlock
    )
    const chainNow = BigInt(block.timestamp)
    const issuerId =
      opened.env.GUARDIAN_ISSUER_ID ||
      keccak256(stringToHex("Guardian Phase 1 testnet attester"))
    if (!/^0x[0-9a-f]{64}$/i.test(issuerId))
      throw new Error("Issuer ID configuration is invalid")
    const issuerAccount = privateKeyToAccount(
      opened.env.GUARDIAN_ISSUER_PRIVATE_KEY
    )
    const [issuerSigner, epoch] = await client.readContract({
      address: deployment.identityRegistry,
      abi: identityAbi,
      functionName: "issuers",
      args: [issuerId],
    })
    if (
      getAddress(issuerSigner) !== getAddress(issuerAccount.address) ||
      getAddress(issuerSigner) === owner
    )
      throw new Error(
        "Configured attester does not match the current authorized issuer"
      )
    const agentAddress = getAddress(opened.env.GUARDIAN_AGENT_SIGNER_ADDRESS)
    const signer = opened.cloudflare
      ? await opened.env.GUARDIAN_SIGNER.fetch("https://signer/address", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${opened.env.GUARDIAN_SIGNER_SERVICE_TOKEN || ""}`,
          },
          body: "{}",
        }).then(async (response) => {
          if (!response.ok) throw new Error("Signer service unavailable")
          return response.json()
        })
      : await signerAddress()
    if (getAddress(signer.address) !== agentAddress)
      throw new Error("Configured agent address does not match signer service")
    if (
      agentAddress === owner ||
      agentAddress === getAddress(issuerAccount.address)
    )
      throw new Error("Agent signer must be distinct from owner and issuer")
    const claim = {
      owner,
      claimType: ME_ID_PRESENT,
      issuerId,
      epoch: BigInt(epoch),
      checkedAt: checkedAtSeconds,
      issuedAt: chainNow,
      expiresAt: checkedAtSeconds + 3600n,
      nonce: BigInt(`0x${randomBytes(32).toString("hex")}`),
      evidenceDigest: `0x${digestHex}`,
    }
    const signature = await issuerAccount.signTypedData({
      domain: {
        name: "GuardianIdentityAttestation",
        version: "1",
        chainId: config.chainId,
        verifyingContract: deployment.identityRegistry,
      },
      types: claimTypes,
      primaryType: "Claim",
      message: claim,
    })
    const mandateExpiry = chainNow + 7n * 86400n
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
        issuer: getAddress(issuerAccount.address),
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
  } catch {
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
