import { randomBytes } from "node:crypto"
import {
  createPublicClient,
  getAddress,
  http,
  isAddress,
  keccak256,
  stringToHex,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import identityAbi from "../../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
import { claimTypes, ME_ID_PRESENT } from "../../shared/typed-data.mjs"

// Arena enrollment claims. Only the private arena identity Worker runs this
// code, because only it holds the arena issuer key. The app asks it to sign
// after checking the owner's signature and running the ME ID lookup. The
// Worker does not trust the app for anything it can check itself: the owner,
// chain, registry and issuer come from its own configuration and the chain.

export const ARENA_ISSUER_ID = keccak256(
  stringToHex("Guardian Phase 05 arena issuer")
)
const CHAIN_ID = 400
const MAX_CHECK_AGE_SECONDS = 300n
const MAX_CHECK_LEAD_SECONDS = 60n
const CLAIM_LIFETIME_SECONDS = 3600n

export class ArenaClaimRefusal extends Error {
  constructor(message) {
    super(message)
    this.name = "ArenaClaimRefusal"
  }
}

function issuerAccount(env) {
  const key = env.GUARDIAN_ARENA_ISSUER_PRIVATE_KEY?.trim()
  if (!/^0x[0-9a-fA-F]{64}$/.test(key || ""))
    throw new Error("Arena issuer key is not configured")
  const account = privateKeyToAccount(key)
  if (
    !isAddress(env.GUARDIAN_ARENA_ISSUER_ADDRESS || "") ||
    getAddress(env.GUARDIAN_ARENA_ISSUER_ADDRESS) !== account.address
  )
    throw new Error("Arena issuer address does not match its key")
  return account
}

// The issuer address this Worker signs with, after checking it against its
// configured public address. The app compares it with its own configuration.
export function arenaIssuerAddress(env) {
  return issuerAccount(env).address
}

function arenaRegistry(env) {
  const deployment = JSON.parse(env.GUARDIAN_ARENA_DEPLOYMENT_JSON || "null")
  if (
    deployment?.chainId !== CHAIN_ID ||
    !isAddress(deployment.identityRegistry || "") ||
    !isAddress(env.GUARDIAN_EXPECTED_OWNER || "") ||
    getAddress(
      deployment.owner || "0x0000000000000000000000000000000000000000"
    ) !== getAddress(env.GUARDIAN_EXPECTED_OWNER)
  )
    throw new Error("Arena deployment is not configured")
  return getAddress(deployment.identityRegistry)
}

export function arenaChainClient(env) {
  return createPublicClient({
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
}

// Signs one ME ID claim for the configured arena owner.
//
//   input  { owner, identityRegistry, evidenceDigest, checkedAt }
//          checkedAt is the ME ID observation time in Unix seconds.
//
// Returns { claim, signature, issuerAddress }; bigint fields are strings.
export async function signArenaClaim({
  env,
  input,
  client = arenaChainClient(env),
}) {
  if (Number(env.EXPECTED_EVM_CHAIN_ID) !== CHAIN_ID)
    throw new Error("Arena chain is not configured")
  const account = issuerAccount(env)
  const registry = arenaRegistry(env)
  if (
    !isAddress(input?.owner || "") ||
    getAddress(input.owner) !== getAddress(env.GUARDIAN_EXPECTED_OWNER)
  )
    throw new ArenaClaimRefusal("Only the arena owner can be enrolled")
  if (
    !isAddress(input.identityRegistry || "") ||
    getAddress(input.identityRegistry) !== registry
  )
    throw new ArenaClaimRefusal("Not the arena identity registry")
  const evidence = String(input.evidenceDigest || "")
  if (!/^0x[0-9a-fA-F]{64}$/.test(evidence))
    throw new ArenaClaimRefusal("The identity observation is incomplete")
  if (!/^\d{1,12}$/.test(String(input.checkedAt ?? "")))
    throw new ArenaClaimRefusal("The identity observation is incomplete")
  const checkedAt = BigInt(input.checkedAt)
  if (checkedAt <= 0n)
    throw new ArenaClaimRefusal("The identity observation is incomplete")

  if ((await client.getChainId()) !== CHAIN_ID)
    throw new Error("Configured RPC is not ME testnet")
  const block = await client.getBlock({ blockTag: "latest" })
  const chainNow = block.timestamp
  if (
    chainNow > checkedAt + MAX_CHECK_AGE_SECONDS ||
    checkedAt > chainNow + MAX_CHECK_LEAD_SECONDS
  )
    throw new ArenaClaimRefusal("The ME ID check is too old; check it again")
  const [registeredIssuer, epoch] = await client.readContract({
    address: registry,
    abi: identityAbi,
    functionName: "issuers",
    args: [ARENA_ISSUER_ID],
  })
  if (getAddress(registeredIssuer) !== account.address || epoch === 0n)
    throw new ArenaClaimRefusal(
      "Arena issuer configuration does not match the chain"
    )

  const owner = getAddress(input.owner)
  const claim = {
    owner,
    claimType: ME_ID_PRESENT,
    issuerId: ARENA_ISSUER_ID,
    epoch,
    checkedAt,
    issuedAt: chainNow > checkedAt ? chainNow : checkedAt,
    expiresAt: checkedAt + CLAIM_LIFETIME_SECONDS,
    nonce: BigInt(`0x${randomBytes(32).toString("hex")}`),
    evidenceDigest: evidence.toLowerCase(),
  }
  const signature = await account.signTypedData({
    domain: {
      name: "GuardianIdentityAttestation",
      version: "1",
      chainId: CHAIN_ID,
      verifyingContract: registry,
    },
    types: claimTypes,
    primaryType: "Claim",
    message: claim,
  })
  return {
    claim: Object.fromEntries(
      Object.entries(claim).map(([key, value]) => [
        key,
        typeof value === "bigint" ? value.toString() : value,
      ])
    ),
    signature,
    issuerAddress: account.address,
  }
}
