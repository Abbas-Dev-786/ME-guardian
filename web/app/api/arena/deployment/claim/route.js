import { getCloudflareContext } from "@opennextjs/cloudflare"
import {
  createPublicClient,
  getAddress,
  http,
  keccak256,
  stringToHex,
  verifyMessage,
} from "viem"
import { randomBytes } from "node:crypto"
import { lookupThroughIdentityService } from "@/server/identity/cloudflare-lookup.mjs"
import { claimTypes, ME_ID_PRESENT } from "@/shared/typed-data.mjs"
import { arenaEnrollmentMessage } from "@/shared/arena-deployment.mjs"
import identityAbi from "@/shared/abi/IdentityAttestationRegistry.json" with { type: "json" }

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const arenaIssuerId = keccak256(stringToHex("Guardian Phase 05 arena issuer"))
const json = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })

export async function POST(request) {
  try {
    const { env } = await getCloudflareContext({ async: true })
    if (!env.GUARDIAN_IDENTITY_DB || !env.GUARDIAN_ME_IDENTITY?.fetch)
      return json({ error: "Arena enrollment services are unavailable." }, 503)
    if (request.headers.get("origin") !== env.GUARDIAN_ORIGIN)
      return json({ error: "Request origin is not allowed." }, 403)
    if (request.headers.get("host") !== new URL(env.GUARDIAN_ORIGIN).host)
      return json({ error: "Request host is not allowed." }, 403)
    const input = await request.json()
    const owner = getAddress(input.owner)
    const nonce = String(input.nonce || "")
    if (
      owner !== getAddress(env.GUARDIAN_EXPECTED_OWNER) ||
      !/^0x[0-9a-f]{64}$/i.test(nonce)
    )
      return json({ error: "Invalid arena enrollment request." }, 400)
    const row = await env.GUARDIAN_IDENTITY_DB.prepare(
      "SELECT deployment_json FROM guardian_arena_deployment WHERE singleton=1"
    ).first()
    if (!row) return json({ error: "Arena deployment is not recorded." }, 409)
    const deployment = JSON.parse(row.deployment_json)
    if (
      deployment.owner?.toLowerCase() !== owner.toLowerCase() ||
      !deployment.vault ||
      deployment.status !== "deployed-awaiting-agent-and-payee-setup"
    )
      return json(
        { error: "Arena deployment is not ready for enrollment." },
        409
      )
    const signedMessage = arenaEnrollmentMessage({
      chainId: 400,
      owner,
      vault: deployment.vault,
      agent: deployment.agentSignerAddress,
      nonce,
    })
    if (
      typeof input.signature !== "string" ||
      !(await verifyMessage({
        address: owner,
        message: signedMessage,
        signature: input.signature,
      }))
    )
      return json({ error: "The configured owner signature is required." }, 403)

    const identity = await lookupThroughIdentityService(
      env.GUARDIAN_ME_IDENTITY,
      { address: owner, network: "testnet", layer: "hub" },
      env.GUARDIAN_IDENTITY_SERVICE_TOKEN
    )
    if (identity.status !== "associated" || !identity.privateEvidence)
      return json(
        { error: "A fresh Guardian ME ID association is required." },
        409
      )
    const evidence = String(identity.evidenceDigest || "").replace(/^0x/i, "")
    const checkedAt = BigInt(Math.floor(Date.parse(identity.checkedAt) / 1000))
    if (!/^[0-9a-f]{64}$/i.test(evidence) || checkedAt <= 0n)
      return json({ error: "The identity observation is incomplete." }, 409)

    const rpcClient = createPublicClient({
      transport: http(env.EVM_RPC_URL, {
        fetchOptions: {
          headers: {
            accept: "application/json",
            "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
          },
        },
        timeout: 15_000,
        retryCount: 1,
      }),
    })
    if ((await rpcClient.getChainId()) !== 400)
      return json({ error: "Configured ME testnet RPC is unavailable." }, 503)
    const block = await rpcClient.getBlock({ blockTag: "latest" })
    const chainNow = block.timestamp
    if (chainNow > checkedAt + 300n || checkedAt > chainNow + 60n)
      return json({ error: "The ME ID check is too old; check it again." }, 409)
    const [issuerAddress, epoch] = await rpcClient.readContract({
      address: getAddress(deployment.identityRegistry),
      abi: identityAbi,
      functionName: "issuers",
      args: [arenaIssuerId],
    })
    if (
      getAddress(issuerAddress) !==
      getAddress(env.GUARDIAN_ARENA_ISSUER_ADDRESS)
    )
      return json(
        { error: "Arena issuer configuration does not match the chain." },
        409
      )

    const claim = {
      owner,
      claimType: ME_ID_PRESENT,
      issuerId: arenaIssuerId,
      epoch,
      checkedAt,
      issuedAt: chainNow > checkedAt ? chainNow : checkedAt,
      expiresAt: checkedAt + 3600n,
      nonce: BigInt(`0x${randomBytes(32).toString("hex")}`),
      evidenceDigest: `0x${evidence.toLowerCase()}`,
    }
    const { privateKeyToAccount } = await import("viem/accounts")
    const issuer = privateKeyToAccount(
      env.GUARDIAN_ARENA_ISSUER_PRIVATE_KEY.trim()
    )
    const signature = await issuer.signTypedData({
      domain: {
        name: "GuardianIdentityAttestation",
        version: "1",
        chainId: 400,
        verifyingContract: getAddress(deployment.identityRegistry),
      },
      types: claimTypes,
      primaryType: "Claim",
      message: claim,
    })
    const now = Date.now()
    await env.GUARDIAN_IDENTITY_DB.prepare(
      "DELETE FROM guardian_arena_enrollment_challenges WHERE expires_at<?"
    )
      .bind(now)
      .run()
    const inserted = await env.GUARDIAN_IDENTITY_DB.prepare(
      "INSERT INTO guardian_arena_enrollment_challenges(nonce,owner_address,created_at,expires_at) VALUES (?,?,?,?) ON CONFLICT(nonce) DO NOTHING"
    )
      .bind(nonce.toLowerCase(), owner.toLowerCase(), now, now + 5 * 60_000)
      .run()
    if (!inserted.meta?.changes)
      return json({ error: "This enrollment request was already used." }, 409)
    const publicIdentity = { ...identity }
    delete publicIdentity.privateEvidence
    return json({
      owner,
      vault: deployment.vault,
      passportRegistry: deployment.passportRegistry,
      agentSigner: deployment.agentSignerAddress,
      claim: Object.fromEntries(
        Object.entries(claim).map(([key, value]) => [
          key,
          typeof value === "bigint" ? value.toString() : value,
        ])
      ),
      signature,
      observation: publicIdentity,
    })
  } catch (error) {
    console.error(
      "Arena enrollment claim failed:",
      error instanceof Error ? error.message : "unknown error"
    )
    return json({ error: "Arena enrollment claim is unavailable." }, 503)
  }
}
