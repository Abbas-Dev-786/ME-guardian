import { ContractFunctionRevertedError, keccak256, stringToHex } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import passportAbi from "./abi/AgentPassportRegistry.json" with { type: "json" }
import identityAbi from "./abi/IdentityAttestationRegistry.json" with { type: "json" }

// Asks the live AgentPassportRegistry to enroll an agent for a vault with an
// ME ID claim that Guardian's issuer did not sign. It is an eth_call: nothing
// is sent and no wallet is needed, because a call may name any sender, here
// the vault's owner. The registry should refuse with InvalidClaim, which shows
// that the chain accepts only claims from the registered issuer, and that
// issuer signs only after an ME ID association check.
//
// `signer` is for tests: with the registered issuer's key the same claim is
// accepted, so a refusal is about the signature and not a malformed claim.
const abi = [
  ...passportAbi,
  ...identityAbi.filter((item) => item.type === "error"),
]

export async function enrollWithoutGuardianClaim({
  client,
  passportRegistry,
  identityRegistry,
  vault,
  owner,
  issuerId,
  signer = privateKeyToAccount(generatePrivateKey()),
}) {
  const [block, issuer, claimType] = await Promise.all([
    client.getBlock({ blockTag: "latest" }),
    client.readContract({
      address: identityRegistry,
      abi: identityAbi,
      functionName: "issuers",
      args: [issuerId],
    }),
    client.readContract({
      address: identityRegistry,
      abi: identityAbi,
      functionName: "ME_ID_PRESENT",
    }),
  ])
  const now = block.timestamp
  const claim = {
    owner,
    claimType,
    issuerId,
    epoch: issuer[1],
    checkedAt: now - 5n,
    issuedAt: now - 5n,
    expiresAt: now + 1800n,
    nonce: BigInt(keccak256(stringToHex(`${signer.address}:${now}`))),
    evidenceDigest: keccak256(stringToHex("no ME ID check was made")),
  }
  const digest = await client.readContract({
    address: identityRegistry,
    abi: identityAbi,
    functionName: "hashClaim",
    args: [claim],
  })
  const signature = await signer.sign({ hash: digest })
  const outcome = {
    blockNumber: block.number.toString(),
    claimSigner: signer.address,
    registeredIssuer: issuer[0],
  }
  try {
    await client.simulateContract({
      address: passportRegistry,
      abi,
      functionName: "enroll",
      args: [vault, signer.address, now + 86400n, 0n, claim, signature],
      account: owner,
    })
    return { ...outcome, refused: false, errorName: null }
  } catch (error) {
    const revert = error?.walk?.(
      (cause) => cause instanceof ContractFunctionRevertedError
    )
    if (!revert) throw error
    return {
      ...outcome,
      refused: true,
      errorName: revert.data?.errorName ?? null,
      errorSignature: revert.signature ?? null,
    }
  }
}
