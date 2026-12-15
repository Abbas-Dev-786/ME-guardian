import { readFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import {
  decodeFunctionData,
  getAddress,
  keccak256,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem"
import { loadConfig } from "./lib/config.mjs"
import { custody, nativeMovement, relay } from "./lib/custody.mjs"
import {
  calldata,
  confirmed,
  liveContext,
  ownerTransaction,
  read,
  summary,
  writeJson,
} from "./lib/deploy.mjs"
import {
  enroll,
  eventArgs,
  expectRevert,
  gateState,
  nonce,
} from "./lib/enrollment.mjs"
import { writeEvidenceArtifact } from "./lib/evidence.mjs"
import {
  smokePrefix,
  verifyBuild,
  enrollmentIssuerId,
} from "./lib/phase02-build.mjs"
import { relayFunding } from "./lib/me-fees.mjs"
import { privateKeyToAccount } from "viem/accounts"
import {
  claimDigest,
  claimTypes,
  paymentIntentTypes,
} from "../shared/typed-data.mjs"

const payeeId = keccak256(stringToHex("Guardian Phase 1 synthetic payee"))
const purposeHash = keccak256(stringToHex("Phase 1 test payment"))

async function resumeInitialEnrollment(ctx, deployment, state, prefix) {
  prefix = (await state.get("enrollment-attempt-prefix:" + prefix)) || prefix
  const enrollmentRow = await ctx.queue.get(
    prefix + "Enroll Guardian test agent"
  )
  if (!enrollmentRow?.hash)
    throw new Error("The original Phase 02 enrollment receipt is missing")
  const decoded = decodeFunctionData({
    abi: ctx.artifacts.passportRegistry.abi,
    data: enrollmentRow.transaction.data,
  })
  if (decoded.functionName !== "enroll")
    throw new Error("Saved Phase 02 enrollment calldata is invalid")
  const [vault, agentAddress, mandateExpiry, policyVersion, claim, signature] =
    decoded.args
  const receipt = await confirmed(
    ctx,
    enrollmentRow.hash,
    enrollmentRow.transaction
  )
  const { agentId } = eventArgs(
    ctx,
    "passportRegistry",
    deployment.passportRegistry,
    receipt,
    "AgentRegistered"
  )
  const mandate = await read(
    ctx,
    "passportRegistry",
    deployment.passportRegistry,
    "getMandate",
    [agentId],
    receipt.blockNumber
  )
  const claimHash = claimDigest(
    ctx.config.chainId,
    deployment.identityRegistry,
    claim
  )
  if (
    getAddress(vault) !== getAddress(deployment.vault) ||
    getAddress(mandate.owner) !== ctx.owner ||
    getAddress(mandate.vault) !== getAddress(deployment.vault) ||
    getAddress(mandate.signer) !== getAddress(agentAddress) ||
    mandate.claimHash !== claimHash ||
    mandate.revoked ||
    BigInt(claim.epoch) !== 1n ||
    BigInt(await state.get("agentId")) !== agentId
  )
    throw new Error("Saved Phase 02 enrollment does not match epoch one")

  const originalIssuerKey = await state.get("phase02EpochOneIssuerKey")
  if (!originalIssuerKey)
    throw new Error("The epoch-one issuer key was not preserved")
  const issuer = privateKeyToAccount(originalIssuerKey)
  const identityDomain = {
    name: "GuardianIdentityAttestation",
    version: "1",
    chainId: ctx.config.chainId,
    verifyingContract: deployment.identityRegistry,
  }
  const sign = (value, account = issuer) =>
    account.signTypedData({
      domain: identityDomain,
      types: claimTypes,
      primaryType: "Claim",
      message: value,
    })
  const enrollmentArgs = (value, proof) => [
    vault,
    agentAddress,
    BigInt(mandateExpiry),
    BigInt(policyVersion),
    value,
    proof,
  ]
  const probe = (value, proof) =>
    expectRevert(ctx, {
      address: deployment.passportRegistry,
      contract: "passportRegistry",
      method: "enroll",
      args: enrollmentArgs(value, proof),
      account: ctx.owner,
      blockNumber: receipt.blockNumber,
      errorName: "InvalidClaim",
    })
  const fresh = { ...claim, nonce: BigInt(claim.nonce) + 2n }
  await ctx.client.simulateContract({
    address: deployment.passportRegistry,
    abi: ctx.artifacts.passportRegistry.abi,
    functionName: "enroll",
    args: enrollmentArgs(fresh, await sign(fresh)),
    account: ctx.owner,
    blockNumber: receipt.blockNumber,
  })
  const expired = {
    ...fresh,
    checkedAt: BigInt(claim.checkedAt) - 3600n,
    issuedAt: BigInt(claim.checkedAt) - 3600n,
    expiresAt: BigInt(claim.checkedAt),
  }
  const revoked = { ...claim, nonce: BigInt(claim.nonce) + 1n }
  const agent = await state.role("agent")
  const negatives = {
    invalidSigner: await probe(claim, await sign(claim, agent)),
    replay: await probe(claim, signature),
    expired: await probe(expired, await sign(expired)),
    revoked: await probe(revoked, await sign(revoked)),
  }
  const revocationRow = await ctx.queue.get(
    prefix + "Revoke test claim for enrollment check"
  )
  if (!revocationRow?.hash)
    throw new Error("The original revoked-claim receipt is missing")
  const revocation = await confirmed(
    ctx,
    revocationRow.hash,
    revocationRow.transaction
  )
  const observation = {
    status: "associated",
    address: ctx.owner,
    checkedAt: new Date(Number(claim.checkedAt) * 1000).toISOString(),
    method: "getMeIdByAddress",
    network: ctx.config.identityNetwork,
    layer: ctx.config.identityLayer,
    evidenceDigest: claim.evidenceDigest,
  }
  await state.replace("issuance", {
    claim,
    observation,
    mandateExpiry: BigInt(mandateExpiry),
  })
  await state.replace("agentId", agentId)
  return {
    agentId,
    owner: ctx.owner,
    issuer: issuer.address,
    claimHash,
    observation,
    receipt: summary(receipt),
    rotation: null,
    revocation: summary(revocation),
    negativeProbes: negatives,
    resumedFromConfirmedReceipt: true,
  }
}

async function signedIntent(ctx, deployment, state, recipient, reason) {
  const agent = await state.role("agent")
  const base = await state.get("intent:ASSET-03")
  if (!base) throw new Error("Approved payment must run before denial probes")
  const [block, payee, policyVersion] = await Promise.all([
    ctx.client.getBlock(),
    read(ctx, "vault", deployment.vault, "approvedPayees", [payeeId]),
    read(ctx, "vault", deployment.vault, "policyVersion"),
  ])
  const mismatch = reason === 10
  if (
    !payee[2] ||
    (mismatch && getAddress(recipient) === getAddress(payee[0])) ||
    (!mismatch && getAddress(recipient) !== getAddress(payee[0]))
  )
    throw new Error("Live payee or denial recipient is invalid")
  const intent = {
    agentId: BigInt(base.agentId),
    agentSigner: agent.address,
    asset: zeroAddress,
    payeeId,
    payeeVersion: payee[1],
    proposedRecipient: recipient,
    amount: BigInt(base.amount),
    nonce: nonce(),
    deadline: block.timestamp + 1200n,
    policyVersion,
    purposeHash,
  }
  const signature = await agent.signTypedData({
    domain: {
      name: "GuardianVault",
      version: "1",
      chainId: ctx.config.chainId,
      verifyingContract: deployment.vault,
    },
    types: paymentIntentTypes,
    primaryType: "PaymentIntent",
    message: intent,
  })
  return { intent, signature }
}

async function deniedPayment(ctx, deployment, state, label, recipient, reason) {
  const requestKey = "denialIntent:" + label
  let request = await state.get(requestKey)
  if (request) {
    request.intent = {
      ...request.intent,
      agentId: BigInt(request.intent.agentId),
      payeeVersion: BigInt(request.intent.payeeVersion),
      amount: BigInt(request.intent.amount),
      nonce: BigInt(request.intent.nonce),
      deadline: BigInt(request.intent.deadline),
      policyVersion: BigInt(request.intent.policyVersion),
    }
  } else {
    request = await signedIntent(ctx, deployment, state, recipient, reason)
    await state.put(requestKey, request)
  }
  const { intent, signature } = request
  const relayer = await state.role("relayer")
  const receipt = await relay(
    ctx,
    state,
    relayer,
    smokePrefix(deployment) + label,
    deployment.vault,
    calldata(ctx, "vault", "requestPayment", [intent, signature])
  )
  const denial = eventArgs(
    ctx,
    "vault",
    deployment.vault,
    receipt,
    "PaymentDenied"
  )
  const context = eventArgs(
    ctx,
    "vault",
    deployment.vault,
    receipt,
    "PaymentDecisionContext"
  )
  const [nonceUsed, actualRecipient, block] = await Promise.all([
    read(
      ctx,
      "vault",
      deployment.vault,
      "usedNonces",
      [intent.agentId, intent.nonce],
      receipt.blockNumber
    ),
    read(
      ctx,
      "vault",
      deployment.vault,
      "approvedPayees",
      [payeeId],
      receipt.blockNumber
    ),
    ctx.client.getBlock({ blockNumber: receipt.blockNumber }),
  ])
  if (
    denial.reasonCode !== reason ||
    !nonceUsed ||
    denial.agentId !== intent.agentId ||
    context.payeeActive !== true ||
    context.requestHash !== denial.requestHash ||
    context.recordedPayout !== actualRecipient[0] ||
    (reason === 10
      ? context.recordedPayout === intent.proposedRecipient
      : context.recordedPayout !== intent.proposedRecipient) ||
    block.hash !== receipt.blockHash
  )
    throw new Error(
      "Live authenticated denial differs from its expected context"
    )
  return {
    reasonCode: denial.reasonCode,
    consumedNonce: intent.nonce,
    intentDigest: denial.requestHash,
    context,
    movement: await nativeMovement(
      ctx,
      receipt,
      deployment.vault,
      recipient,
      0n
    ),
  }
}

async function mineUnauthorizedRecovery(ctx, deployment, state) {
  const relayer = await state.role("relayer")
  const to = deployment.vault
  const data = calldata(ctx, "vault", "recover", [ctx.owner, 1n])
  const expected = await expectRevert(ctx, {
    address: to,
    contract: "vault",
    method: "recover",
    args: [ctx.owner, 1n],
    account: relayer.address,
    errorName: "Unauthorized",
  })
  let saved = await state.get("minedRevert")
  if (!saved) {
    const nonceValue = await ctx.client.getTransactionCount({
      address: relayer.address,
      blockTag: "pending",
    })
    const gasPrice = await ctx.client.getGasPrice()
    const gas = 180000n
    const raw = await relayer.signTransaction({
      type: "legacy",
      chainId: ctx.config.chainId,
      to,
      data,
      value: 0n,
      gasPrice,
      gas,
      nonce: nonceValue,
    })
    saved = await state.put("minedRevert", {
      raw,
      hash: keccak256(raw),
      transaction: {
        from: relayer.address,
        nonce: toHex(nonceValue),
        to,
        data,
        value: "0x0",
      },
    })
  }
  if (saved.transaction.data !== data || saved.transaction.to !== to)
    throw new Error("Saved mined revert differs from the unauthorized recovery")
  let transaction
  try {
    transaction = await ctx.client.getTransaction({ hash: saved.hash })
  } catch (error) {
    if (error.name !== "TransactionNotFoundError") throw error
  }
  if (!transaction)
    await ctx.client.sendRawTransaction({ serializedTransaction: saved.raw })
  const receipt = await ctx.client.waitForTransactionReceipt({
    hash: saved.hash,
    confirmations: ctx.config.confirmations,
    timeout: 90000,
  })
  const [mined, block] = await Promise.all([
    ctx.client.getTransaction({ hash: saved.hash }),
    ctx.client.getBlock({ blockNumber: receipt.blockNumber }),
  ])
  if (
    receipt.status !== "reverted" ||
    receipt.logs.length !== 0 ||
    receipt.blockHash !== block.hash ||
    mined.blockHash !== block.hash ||
    getAddress(mined.to) !== getAddress(to) ||
    mined.input !== data ||
    getAddress(mined.from) !== getAddress(relayer.address)
  )
    throw new Error("Controlled unauthorized call did not mine as a revert")
  return {
    method: "eth_sendRawTransaction",
    expectedRevert: expected.revert,
    hash: receipt.transactionHash,
    status: receipt.status,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    gasUsed: receipt.gasUsed,
    from: receipt.from,
    to: receipt.to,
    movement: await nativeMovement(
      ctx,
      receipt,
      deployment.vault,
      relayer.address,
      0n
    ),
  }
}

async function rotateAndQuarantine(ctx, deployment, state, prefix) {
  const issuance = await state.get("issuance")
  const issuerId = issuance.claim.issuerId
  const epochOne = BigInt(issuance.claim.epoch)
  const originalKey =
    (await state.get("phase02EpochOneIssuerKey")) ||
    (await state.put(
      "phase02EpochOneIssuerKey",
      await state.get("role:issuer")
    ))
  const oldIssuer = privateKeyToAccount(originalKey)
  const current = await read(
    ctx,
    "identityRegistry",
    deployment.identityRegistry,
    "issuers",
    [issuerId]
  )
  const nextIssuer = await state.role("nextIssuer")
  const rotationLabel = prefix + "Rotate test issuer"
  const rotationOperation = {
    to: deployment.identityRegistry,
    data: calldata(ctx, "identityRegistry", "rotateIssuer", [
      issuerId,
      nextIssuer.address,
    ]),
  }
  let rotation
  let signer
  let epoch
  if (BigInt(current[1]) === epochOne) {
    if (getAddress(current[0]) !== getAddress(oldIssuer.address))
      throw new Error("Unexpected epoch-one issuer before rotation")
    rotation = await ownerTransaction(ctx, rotationLabel, rotationOperation)
    ;[signer, epoch] = await read(
      ctx,
      "identityRegistry",
      deployment.identityRegistry,
      "issuers",
      [issuerId],
      rotation.blockNumber
    )
  } else if (
    BigInt(current[1]) === epochOne + 1n &&
    getAddress(current[0]) === getAddress(nextIssuer.address) &&
    (await ctx.queue.get(rotationLabel))?.hash
  ) {
    rotation = await ownerTransaction(ctx, rotationLabel, rotationOperation)
    signer = current[0]
    epoch = current[1]
  } else {
    throw new Error("Issuer rotation did not advance to the expected epoch")
  }
  if (
    getAddress(signer) !== getAddress(nextIssuer.address) ||
    epoch !== epochOne + 1n
  )
    throw new Error("Issuer rotation did not advance to the expected epoch")
  const rotationBlock = await ctx.client.getBlock({
    blockNumber: rotation.blockNumber,
  })
  const staleClaim = {
    ...issuance.claim,
    nonce: BigInt(issuance.claim.nonce) + 17n,
    checkedAt: rotationBlock.timestamp,
    issuedAt: rotationBlock.timestamp,
    expiresAt: rotationBlock.timestamp + 3600n,
  }
  const staleSignature = await oldIssuer.signTypedData({
    domain: {
      name: "GuardianIdentityAttestation",
      version: "1",
      chainId: ctx.config.chainId,
      verifyingContract: deployment.identityRegistry,
    },
    types: claimTypes,
    primaryType: "Claim",
    message: staleClaim,
  })
  const staleClaimProbe = await expectRevert(ctx, {
    address: deployment.passportRegistry,
    contract: "passportRegistry",
    method: "enroll",
    args: [
      deployment.vault,
      (await state.role("agent")).address,
      BigInt(issuance.mandateExpiry),
      0n,
      staleClaim,
      staleSignature,
    ],
    account: ctx.owner,
    blockNumber: rotation.blockNumber,
    errorName: "InvalidClaim",
  })
  await state.replace("role:issuer", await state.get("role:nextIssuer"))
  const quarantineLabel = prefix + "Quarantine old issuer epoch"
  const quarantineOperation = {
    to: deployment.identityRegistry,
    data: calldata(ctx, "identityRegistry", "quarantineEpoch", [
      issuerId,
      epochOne,
    ]),
  }
  let quarantined = await read(
    ctx,
    "identityRegistry",
    deployment.identityRegistry,
    "isEpochQuarantined",
    [issuerId, epochOne]
  )
  let quarantine
  if (!quarantined) {
    quarantine = await ownerTransaction(
      ctx,
      quarantineLabel,
      quarantineOperation
    )
    quarantined = await read(
      ctx,
      "identityRegistry",
      deployment.identityRegistry,
      "isEpochQuarantined",
      [issuerId, epochOne],
      quarantine.blockNumber
    )
  } else if ((await ctx.queue.get(quarantineLabel))?.hash) {
    quarantine = await ownerTransaction(
      ctx,
      quarantineLabel,
      quarantineOperation
    )
  }
  if (!quarantine) throw new Error("Quarantine receipt is not recorded")
  if (!quarantined) throw new Error("Old issuer epoch is not quarantined")
  return {
    oldEpoch: epochOne,
    newEpoch: epoch,
    signer,
    rotation: summary(rotation),
    staleClaimProbe,
    quarantine: summary(quarantine),
  }
}

if (process.loadEnvFile && !process.env.GUARDIAN_PROFILE)
  process.loadEnvFile(".env")

const config = loadConfig()
if (config.profile !== "live-me")
  throw new Error("Phase 02 smoke requires the live-me profile")

const manifest = JSON.parse(await readFile("deployments/live-me.json", "utf8"))
const startedAtUtc = new Date().toISOString()
const ctx = await liveContext(config)
try {
  if (manifest.chainId !== config.chainId || manifest.owner !== ctx.owner)
    throw new Error("Deployment and wallet configuration differ")
  if (manifest.deploymentPhase !== "02")
    throw new Error("Phase 02 smoke requires the Phase 02 deployment manifest")
  await verifyBuild(ctx, manifest)
  const [vaultOwner, passport, asset] = await Promise.all([
    ctx.client.readContract({
      address: manifest.vault,
      abi: ctx.artifacts.vault.abi,
      functionName: "owner",
    }),
    ctx.client.readContract({
      address: manifest.vault,
      abi: ctx.artifacts.vault.abi,
      functionName: "passportRegistry",
    }),
    ctx.client.readContract({
      address: manifest.vault,
      abi: ctx.artifacts.vault.abi,
      functionName: "supportedAsset",
    }),
  ])
  if (
    getAddress(vaultOwner) !== ctx.owner ||
    getAddress(passport) !== getAddress(manifest.passportRegistry) ||
    asset !== zeroAddress
  )
    throw new Error(
      "Phase 02 deployment does not match the expected native route"
    )

  const state = gateState(ctx, manifest.vault)
  const prefix = smokePrefix(manifest)
  const issuerState = await read(
    ctx,
    "identityRegistry",
    manifest.identityRegistry,
    "issuers",
    [enrollmentIssuerId(manifest)]
  )
  const enrollment =
    issuerState[1] === 1n
      ? await enroll(ctx, manifest, state, { labelPrefix: prefix })
      : await resumeInitialEnrollment(ctx, manifest, state, prefix)
  const deposit = await custody("ASSET-02", ctx, manifest, state, {
    labelPrefix: prefix,
  })
  const relayer = await state.role("relayer")
  let relayerTopUp = await state.get("relayGasTopUpAmount")
  if (relayerTopUp === null) {
    const required = relayFunding(await ctx.client.getGasPrice(), true) * 3n
    const balance = await ctx.client.getBalance({ address: relayer.address })
    relayerTopUp = await state.put(
      "relayGasTopUpAmount",
      (required > balance ? required - balance : 0n).toString()
    )
  }
  relayerTopUp = BigInt(relayerTopUp)
  if (relayerTopUp > 0n)
    await ownerTransaction(ctx, prefix + "Top up payout relayer fees", {
      to: relayer.address,
      value: relayerTopUp,
    })
  const payment = await custody("ASSET-03", ctx, manifest, state, {
    labelPrefix: prefix,
  })
  const payee = await read(ctx, "vault", manifest.vault, "approvedPayees", [
    payeeId,
  ])
  const recipientMismatch = await deniedPayment(
    ctx,
    manifest,
    state,
    "recipient mismatch",
    ctx.owner,
    10
  )
  const minedRevert = await mineUnauthorizedRecovery(ctx, manifest, state)
  const recovery = await custody("ASSET-04", ctx, manifest, state, {
    labelPrefix: prefix,
  })
  const unfreeze = await ownerTransaction(
    ctx,
    prefix + "Unfreeze after recovery",
    {
      to: manifest.vault,
      data: calldata(ctx, "vault", "setFrozen", [false]),
    }
  )
  const rotationAndQuarantine = await rotateAndQuarantine(
    ctx,
    manifest,
    state,
    prefix
  )
  const quarantinedDenial = await deniedPayment(
    ctx,
    manifest,
    state,
    "quarantined epoch denial",
    payee[0],
    4
  )
  const agentId = BigInt(await state.get("agentId"))
  const mandateRevocation = await ownerTransaction(
    ctx,
    prefix + "Revoke enrolled mandate",
    {
      to: manifest.passportRegistry,
      data: calldata(ctx, "passportRegistry", "revoke", [agentId]),
    }
  )
  const revokedDenial = await deniedPayment(
    ctx,
    manifest,
    state,
    "revoked mandate denial",
    payee[0],
    2
  )
  const freshEnrollment = await enroll(ctx, manifest, state, {
    labelPrefix: prefix + "Fresh epoch ",
  })
  const issuerId = (await state.get("issuance")).claim.issuerId
  const [currentIssuer, currentEpoch] = await read(
    ctx,
    "identityRegistry",
    manifest.identityRegistry,
    "issuers",
    [issuerId]
  )
  manifest.issuer = {
    id: issuerId,
    signer: currentIssuer,
    epoch: currentEpoch,
    rotation: rotationAndQuarantine.rotation,
  }
  await writeJson(resolve("deployments/live-me.json"), manifest)
  const evidence = {
    phase: "02",
    check: "live-core-smoke",
    status: "PASS",
    revision: execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
    sourceDirty: Boolean(
      execFileSync("git", ["status", "--porcelain"], {
        encoding: "utf8",
      }).trim()
    ),
    deploymentRevision: manifest.revision,
    verifiedContracts: manifest.contracts,
    startedAtUtc,
    completedAtUtc: new Date().toISOString(),
    command: "node --env-file-if-exists=.env web/scripts/phase02-smoke.mjs",
    exitCode: 0,
    environment: "live-me",
    chainId: config.chainId,
    owner: ctx.owner,
    vault: manifest.vault,
    asset: "native",
    evidence: {
      enrollment,
      deposit,
      payoutRelayerTopUp: relayerTopUp,
      approvedPayment: payment,
      recipientMismatchDenial: recipientMismatch,
      minedUnauthorizedRecoveryRevert: minedRevert,
      frozenDenialAndRecovery: recovery,
      unfreeze: summary(unfreeze),
      rotationAndQuarantine,
      quarantinedMandateDenial: quarantinedDenial,
      mandateRevocation: summary(mandateRevocation),
      revokedMandateDenial: revokedDenial,
      freshEpochEnrollment: freshEnrollment,
    },
    artifactRefs: ["../deployments/live-me.json"],
  }
  const artifactRef = await writeEvidenceArtifact(
    resolve("evidence"),
    "phase02-live-smoke.json",
    evidence
  )
  const phasePath = resolve("evidence/phases/02.json")
  const phase = JSON.parse(await readFile(phasePath, "utf8"))
  phase.status = "IN_PROGRESS"
  phase.completedAtUtc = null
  phase.updatedAtUtc = evidence.completedAtUtc
  phase.checkIds = {
    ...phase.checkIds,
    "live-core-deployment": "PASS",
    "live-payment-smoke": "PASS",
  }
  phase.artifactRefs = [
    ...new Set([...(phase.artifactRefs || []), artifactRef]),
  ]
  await writeJson(phasePath, phase)
  console.log("Phase 02 live smoke passed.")
  console.log(`Agent ID: ${enrollment.agentId}`)
  console.log(`Evidence: evidence/${artifactRef}`)
} finally {
  ctx.close()
}
