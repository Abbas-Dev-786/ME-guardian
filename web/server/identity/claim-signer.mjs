import { createHash, randomBytes } from "node:crypto"
import {
  createPublicClient,
  getAddress,
  http,
  isAddress,
  keccak256,
  stringToHex,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { claimTypes, ME_ID_PRESENT } from "../../shared/typed-data.mjs"
import identityAbi from "../../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "../vaults/platform.mjs"
import { waitForClaimChainTime } from "./claim-chain-time.mjs"

// Signs an identity claim for one wallet. This runs only in the isolated
// identity Worker, which alone holds the issuer key. The web app sends a wallet
// and a vault. The Worker checks on chain that the wallet owns a vault from an
// approved factory (or the legacy vault), runs the ME ID lookup itself, and
// signs only what it has verified. The web app never sees the key.

export class ClaimRefusal extends Error {
  constructor(message) {
    super(message)
    this.name = "ClaimRefusal"
  }
}

function chainClient(env) {
  return createPublicClient({
    transport: http(env.EVM_RPC_URL, {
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
}

export async function signOwnerClaim({
  env,
  lookup,
  input,
  client = chainClient(env),
  waitOptions,
}) {
  const chainId = Number(env.EXPECTED_EVM_CHAIN_ID)
  if (!Number.isSafeInteger(chainId) || !env.GUARDIAN_ISSUER_PRIVATE_KEY)
    throw new Error("Identity signing is not configured")
  if (
    !isAddress(input?.owner, { strict: false }) ||
    !isAddress(input?.vault, { strict: false }) ||
    input.network !== "testnet" ||
    input.layer !== "hub"
  )
    throw new ClaimRefusal("Invalid claim request")
  const owner = getAddress(input.owner)
  const vault = getAddress(input.vault)
  if ((await client.getChainId()) !== chainId)
    throw new Error("Worker RPC chain mismatch")

  const platform = platformFromEnvironment(env, chainId)
  let tenant
  try {
    tenant = await verifyTenantVault(client, platform, vault)
  } catch (error) {
    if (error instanceof RejectedVault)
      throw new ClaimRefusal("Wallet does not own an approved vault")
    throw error
  }
  if (tenant.owner !== owner)
    throw new ClaimRefusal("Wallet does not own an approved vault")
  const legacy = env.GUARDIAN_DEPLOYMENT_JSON
    ? deploymentFromEnvironment(env.GUARDIAN_DEPLOYMENT_JSON, chainId)
    : null
  const deployment = deploymentForTenant(platform, legacy, tenant)

  const observation = await lookup({
    address: owner,
    network: input.network,
    layer: input.layer,
  })
  if (observation.status !== "associated" || !observation.privateEvidence)
    throw new ClaimRefusal(
      "A fresh successful Guardian identity observation is required"
    )
  const checkedAt = BigInt(Math.floor(Date.parse(observation.checkedAt) / 1000))
  if (!Number.isFinite(Number(checkedAt)))
    throw new ClaimRefusal("Identity observation timestamp is invalid")
  const digestHex = String(observation.evidenceDigest)
    .replace(/^0x/i, "")
    .toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(digestHex))
    throw new ClaimRefusal("Identity evidence binding is invalid")
  const actualDigest = createHash("sha256")
    .update(JSON.stringify(observation.privateEvidence))
    .digest("hex")
  if (
    actualDigest !== digestHex ||
    observation.privateEvidence.checkedAt !== observation.checkedAt
  )
    throw new ClaimRefusal("Identity evidence integrity check failed")

  const block = await waitForClaimChainTime(
    client,
    checkedAt,
    await client.getBlock({ blockTag: "latest" }),
    waitOptions
  )
  const chainNow = BigInt(block.timestamp)
  const issuerId =
    env.GUARDIAN_ISSUER_ID ||
    keccak256(stringToHex("Guardian Phase 1 testnet attester"))
  if (!/^0x[0-9a-f]{64}$/i.test(issuerId))
    throw new Error("Issuer ID configuration is invalid")
  const issuer = privateKeyToAccount(env.GUARDIAN_ISSUER_PRIVATE_KEY)
  const [issuerSigner, epoch] = await client.readContract({
    address: deployment.identityRegistry,
    abi: identityAbi,
    functionName: "issuers",
    args: [issuerId],
  })
  if (
    getAddress(issuerSigner) !== getAddress(issuer.address) ||
    getAddress(issuerSigner) === owner
  )
    throw new ClaimRefusal(
      "Configured attester does not match the current authorized issuer"
    )
  const claim = {
    owner,
    claimType: ME_ID_PRESENT,
    issuerId,
    epoch: BigInt(epoch),
    checkedAt,
    issuedAt: chainNow,
    expiresAt: checkedAt + 3600n,
    nonce: BigInt(`0x${randomBytes(32).toString("hex")}`),
    evidenceDigest: `0x${digestHex}`,
  }
  const signature = await issuer.signTypedData({
    domain: {
      name: "GuardianIdentityAttestation",
      version: "1",
      chainId,
      verifyingContract: deployment.identityRegistry,
    },
    types: claimTypes,
    primaryType: "Claim",
    message: claim,
  })
  return {
    issuer: getAddress(issuer.address),
    signature,
    claim: Object.fromEntries(
      Object.entries(claim).map(([key, value]) => [
        key,
        typeof value === "bigint" ? value.toString() : value,
      ])
    ),
    chainTime: chainNow.toString(),
    deployment,
    tenant: { source: tenant.source, registrySet: tenant.registrySet },
    observation,
  }
}
