import { getAddress, keccak256, stringToHex, zeroAddress } from "viem"
import vaultAbi from "./abi/GuardianVault.json" with { type: "json" }
import passportAbi from "./abi/AgentPassportRegistry.json" with { type: "json" }
import { exactBaseUnits } from "./asset-amount.mjs"
import { paymentIntentDigest } from "./typed-data.mjs"

const proposalKeys = new Set([
  "payeeId",
  "proposedRecipient",
  "amount",
  "purpose",
])

function assertProposal(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid payment proposal")
  if (Object.keys(value).some((key) => !proposalKeys.has(key)))
    throw new Error(
      "Payment proposals cannot supply chain, vault, owner, agent, asset, nonce, or policy authority"
    )
  if (
    typeof value.payeeId !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(value.payeeId) ||
    typeof value.proposedRecipient !== "string" ||
    !/^0x[0-9a-f]{40}$/i.test(value.proposedRecipient) ||
    typeof value.amount !== "string" ||
    typeof value.purpose !== "string" ||
    value.purpose.length < 1 ||
    value.purpose.length > 240
  )
    throw new Error("Invalid payment proposal")
}

function requireHex(value, size, name) {
  if (
    typeof value !== "string" ||
    !new RegExp(`^0x[0-9a-f]{${size * 2}}$`, "i").test(value)
  )
    throw new Error(`Invalid ${name}`)
  return value.toLowerCase()
}

export function createGuardianClient({
  deployment,
  assetDecimals,
  agentId,
  agentSigner,
  ownerWalletClient,
  publicClient,
  verifyAssociation,
  verifyVendorRegistration,
  signerBoundary,
  relayerBoundary,
  receiptReader,
  verifierOrigin,
  randomNonce = () =>
    BigInt(
      `0x${crypto.getRandomValues(new Uint8Array(16)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "")}`
    ),
}) {
  if (
    !deployment ||
    !Number.isSafeInteger(deployment.chainId) ||
    deployment.chainId < 1 ||
    !deployment.vault ||
    !deployment.passportRegistry ||
    !Number.isSafeInteger(assetDecimals) ||
    assetDecimals < 0 ||
    assetDecimals > 255 ||
    !/^[1-9][0-9]*$/.test(String(agentId)) ||
    !publicClient ||
    typeof signerBoundary !== "function" ||
    typeof relayerBoundary !== "function" ||
    typeof receiptReader !== "function"
  )
    throw new Error("Guardian client configuration is incomplete")
  const vault = getAddress(deployment.vault)
  const passport = getAddress(deployment.passportRegistry)
  const owner = ownerWalletClient?.account?.address
    ? getAddress(ownerWalletClient.account.address)
    : null
  const configuredAgentSigner = agentSigner ? getAddress(agentSigner) : null

  async function verifyMeAssociation(ownerAccount = owner) {
    if (!ownerAccount || typeof verifyAssociation !== "function")
      throw new Error("Owner association verification is unavailable")
    const result = await verifyAssociation(getAddress(ownerAccount))
    if (
      result?.status !== "associated" ||
      result.owner?.toLowerCase() !== getAddress(ownerAccount).toLowerCase()
    )
      throw new Error("ME ID association was not verified for this owner")
    return result
  }

  async function registerAgent({
    claim,
    attestationSignature,
    signer,
    mandateExpiry,
    replacesAgentId = 0n,
  }) {
    if (!ownerWalletClient || !owner)
      throw new Error("Owner wallet consent is required to register an agent")
    if (!claim || !/^0x[0-9a-f]{130}$/i.test(attestationSignature || ""))
      throw new Error(
        "A verified owner claim and attestation signature are required"
      )
    const targetSigner = getAddress(signer)
    const hash = await ownerWalletClient.writeContract({
      address: passport,
      abi: passportAbi,
      functionName: "enroll",
      args: [
        vault,
        targetSigner,
        BigInt(mandateExpiry),
        BigInt(replacesAgentId),
        claim,
        attestationSignature,
      ],
      chain: ownerWalletClient.chain,
      account: owner,
    })
    return {
      transactionHash: hash,
      signer: targetSigner,
      ownerConsentRequired: true,
    }
  }

  async function verifyVendor({ payeeId, payoutAddress, proof }) {
    requireHex(payeeId, 32, "payee ID")
    if (typeof verifyVendorRegistration !== "function")
      throw new Error("Vendor proof verification is unavailable")
    const result = await verifyVendorRegistration({
      payeeId: payeeId.toLowerCase(),
      payoutAddress: getAddress(payoutAddress),
      proof,
      vault,
      chainId: deployment.chainId,
    })
    if (
      result?.payeeId?.toLowerCase() !== payeeId.toLowerCase() ||
      getAddress(result.payoutAddress) !== getAddress(payoutAddress) ||
      getAddress(result.vault) !== vault ||
      Number(result.chainId) !== deployment.chainId
    )
      throw new Error("Vendor proof is not bound to this vault and destination")
    return result
  }

  async function approvePayee({ payeeId, payoutAddress, proof }) {
    if (!ownerWalletClient || !owner)
      throw new Error("Owner wallet consent is required to approve a payee")
    const verified = await verifyVendor({ payeeId, payoutAddress, proof })
    if (
      typeof verified.transaction?.data !== "string" ||
      getAddress(verified.transaction?.to) !== vault
    )
      throw new Error("Verified vendor proof did not produce a vault approval")
    const hash = await ownerWalletClient.sendTransaction({
      account: owner,
      chain: ownerWalletClient.chain,
      to: vault,
      data: verified.transaction.data,
      value: 0n,
    })
    return { transactionHash: hash, ...verified, ownerConsentRequired: true }
  }

  async function preparePaymentIntent(
    proposal,
    { deadlineSeconds = 300 } = {}
  ) {
    assertProposal(proposal)
    if (
      !Number.isSafeInteger(deadlineSeconds) ||
      deadlineSeconds < 30 ||
      deadlineSeconds > 600
    )
      throw new Error("Invalid payment deadline")
    const chainId = await publicClient.getChainId()
    if (chainId !== deployment.chainId)
      throw new Error("Configured chain does not match the deployment")
    const block = await publicClient.getBlock({ blockTag: "latest" })
    if (block.number === null || !block.hash)
      throw new Error("Chain snapshot unavailable")
    const readVault = (functionName, args = []) =>
      publicClient.readContract({
        address: vault,
        abi: vaultAbi,
        functionName,
        args,
        blockNumber: block.number,
      })
    const [
      vaultOwner,
      vaultPassport,
      asset,
      frozen,
      policyVersion,
      mandate,
      payee,
    ] = await Promise.all([
      readVault("owner"),
      readVault("passportRegistry"),
      readVault("supportedAsset"),
      readVault("frozen"),
      readVault("policyVersion"),
      publicClient.readContract({
        address: passport,
        abi: passportAbi,
        functionName: "getMandate",
        args: [BigInt(agentId)],
        blockNumber: block.number,
      }),
      readVault("approvedPayees", [proposal.payeeId]),
    ])
    if (
      getAddress(vaultPassport) !== passport ||
      (owner && getAddress(vaultOwner) !== owner) ||
      frozen ||
      getAddress(mandate.owner) !== getAddress(vaultOwner) ||
      getAddress(mandate.vault) !== vault ||
      mandate.revoked ||
      BigInt(block.timestamp) >= BigInt(mandate.expiresAt) ||
      (configuredAgentSigner &&
        getAddress(mandate.signer) !== configuredAgentSigner) ||
      !payee[2]
    )
      throw new Error(
        "Current vault, mandate, or approved payee state is not eligible"
      )
    const amount = exactBaseUnits(proposal.amount, assetDecimals)
    if (amount <= 0n) throw new Error("Payment amount must be positive")
    let nonce = BigInt(randomNonce())
    if (nonce < 0n || nonce >= 1n << 256n)
      throw new Error("Payment nonce is out of range")
    for (let attempt = 0; attempt < 4; attempt++) {
      const used = await readVault("usedNonces", [BigInt(agentId), nonce])
      if (!used) break
      nonce = BigInt(randomNonce())
      if (attempt === 3)
        throw new Error("Could not allocate an unused payment nonce")
    }
    const intent = {
      agentId: BigInt(agentId),
      agentSigner: getAddress(mandate.signer),
      asset: getAddress(asset),
      payeeId: proposal.payeeId.toLowerCase(),
      payeeVersion: BigInt(payee[1]),
      proposedRecipient: getAddress(proposal.proposedRecipient),
      amount,
      nonce,
      deadline: BigInt(block.timestamp) + BigInt(deadlineSeconds),
      policyVersion: BigInt(policyVersion),
      purposeHash: keccak256(stringToHex(proposal.purpose)),
    }
    const requestHash = paymentIntentDigest(deployment.chainId, vault, intent)
    const finalBlock = await publicClient.getBlock({
      blockNumber: block.number,
    })
    if (finalBlock.hash !== block.hash)
      throw new Error("Chain changed while preparing the request")
    return {
      intent,
      requestHash,
      expectedPayeeAddress: getAddress(payee[0]),
      recipientMatches:
        getAddress(payee[0]) === getAddress(proposal.proposedRecipient),
      sourceBlock: { number: block.number.toString(), hash: block.hash },
    }
  }

  async function signAgentIntent(prepared, operationId) {
    if (!prepared?.intent || typeof operationId !== "string" || !operationId)
      throw new Error("A persisted payment operation is required")
    const requestHash = paymentIntentDigest(
      deployment.chainId,
      vault,
      prepared.intent
    )
    if (requestHash.toLowerCase() !== prepared.requestHash?.toLowerCase())
      throw new Error("Prepared request hash does not match its intent")
    return signerBoundary({
      operationId,
      requestHash,
      intent: prepared.intent,
      deployment: { chainId: deployment.chainId, vault },
    })
  }

  async function submitToVault(prepared, signature, operationId) {
    if (!/^0x[0-9a-f]{130}$/i.test(signature || ""))
      throw new Error("Invalid agent signature")
    const requestHash = paymentIntentDigest(
      deployment.chainId,
      vault,
      prepared.intent
    )
    if (requestHash.toLowerCase() !== prepared.requestHash?.toLowerCase())
      throw new Error("Prepared request hash does not match its intent")
    const result = await relayerBoundary({
      operationId,
      requestHash,
      intent: prepared.intent,
      signature,
      deployment: { chainId: deployment.chainId, vault },
    })
    if (
      result?.requestHash &&
      result.requestHash.toLowerCase() !== requestHash.toLowerCase()
    )
      throw new Error("Relayer returned a different request hash")
    return result
  }

  async function readVaultDecision(transactionHash) {
    const evidence = await receiptReader(transactionHash, deployment)
    if (
      evidence?.requestHash &&
      !/^0x[0-9a-f]{64}$/i.test(evidence.requestHash)
    )
      throw new Error("Verifier returned an invalid request hash")
    return evidence
  }

  async function getVerifierState() {
    const chainId = await publicClient.getChainId()
    if (chainId !== deployment.chainId)
      throw new Error("Configured chain does not match the deployment")
    const block = await publicClient.getBlock({ blockTag: "latest" })
    const [currentOwner, frozen, policyVersion, asset] = await Promise.all([
      publicClient.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "owner",
        blockNumber: block.number,
      }),
      publicClient.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "frozen",
        blockNumber: block.number,
      }),
      publicClient.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "policyVersion",
        blockNumber: block.number,
      }),
      publicClient.readContract({
        address: vault,
        abi: vaultAbi,
        functionName: "supportedAsset",
        blockNumber: block.number,
      }),
    ])
    return {
      chainId,
      vault,
      owner: getAddress(currentOwner),
      frozen,
      policyVersion: policyVersion.toString(),
      asset: getAddress(asset),
      assetIsNative: getAddress(asset) === zeroAddress,
      sourceBlock: { number: block.number.toString(), hash: block.hash },
      verifierUrl: verifierOrigin
        ? new URL("/verify", verifierOrigin).toString()
        : null,
    }
  }

  return Object.freeze({
    verifyMeAssociation,
    registerAgent,
    verifyVendorRegistration: verifyVendor,
    approvePayee,
    preparePaymentIntent,
    signAgentIntent,
    submitToVault,
    readVaultDecision,
    getVerifierState,
  })
}
