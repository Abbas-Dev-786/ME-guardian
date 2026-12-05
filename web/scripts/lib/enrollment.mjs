import { randomBytes } from "node:crypto"
import {
  encodeFunctionData,
  keccak256,
  parseEventLogs,
  stringToHex,
  zeroAddress,
} from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { lookupInWorker } from "../../server/identity/worker-client.mjs"
import {
  claimTypes,
  claimDigest,
  ME_ID_PRESENT,
} from "../../shared/typed-data.mjs"
import { readVerifiedSession } from "./verified-session.mjs"
import { calldata, ownerTransaction, read, summary } from "./deploy.mjs"
import { enrollmentAttempt } from "./enrollment-attempt.mjs"

export const issuerId = keccak256(
  stringToHex("Guardian Phase 1 testnet attester")
)
export const nonce = () => BigInt("0x" + randomBytes(24).toString("hex"))
// Local-only operator state. Persist each generated role and signed payload once
// so a restarted check can reconcile the original transaction.
export function gateState(ctx, vault) {
  ctx.db.exec(
    "CREATE TABLE IF NOT EXISTS gate_private_state (vault TEXT, name TEXT, value TEXT NOT NULL, PRIMARY KEY (vault,name))"
  )
  const get = (name) => {
    const row = ctx.db
      .prepare("SELECT value FROM gate_private_state WHERE vault=? AND name=?")
      .get(vault, name)
    return row ? JSON.parse(row.value) : null
  }
  const put = (name, value) => {
    ctx.db
      .prepare(
        "INSERT INTO gate_private_state VALUES (?,?,?) ON CONFLICT(vault,name) DO NOTHING"
      )
      .run(
        vault,
        name,
        JSON.stringify(value, (_, v) =>
          typeof v === "bigint" ? v.toString() : v
        )
      )
    return get(name)
  }
  const replace = (name, value) => {
    ctx.db
      .prepare(
        "INSERT INTO gate_private_state VALUES (?,?,?) ON CONFLICT(vault,name) DO UPDATE SET value=excluded.value"
      )
      .run(
        vault,
        name,
        JSON.stringify(value, (_, v) =>
          typeof v === "bigint" ? v.toString() : v
        )
      )
    return get(name)
  }
  const role = (name) =>
    privateKeyToAccount(
      get("role:" + name) || put("role:" + name, generatePrivateKey())
    )
  return { get, put, replace, role }
}
export function eventArgs(ctx, contract, address, receipt, eventName) {
  const logs = parseEventLogs({
    abi: ctx.artifacts[contract].abi,
    logs: receipt.logs.filter(
      (l) => l.address.toLowerCase() === address.toLowerCase()
    ),
    eventName,
  })
  if (logs.length !== 1) throw new Error("Expected exactly one " + eventName)
  return logs[0].args
}
export async function expectRevert(
  ctx,
  { address, contract, method, args, account, blockNumber, errorName }
) {
  // Passport calls bubble up the identity registry's InvalidClaim error.
  const abi = [
    ...ctx.artifacts[contract].abi,
    ...ctx.artifacts.identityRegistry.abi.filter(
      (a) =>
        a.type === "error" &&
        !ctx.artifacts[contract].abi.some((b) => b.name === a.name)
    ),
  ]
  try {
    await ctx.client.simulateContract({
      address,
      abi,
      functionName: method,
      args,
      account,
      blockNumber,
    })
  } catch (error) {
    const cause = error.walk?.(
      (e) => e.name === "ContractFunctionRevertedError"
    )
    if (cause?.data?.errorName === errorName)
      return {
        method: "eth_call",
        blockNumber,
        from: account,
        to: address,
        calldataHash: keccak256(
          encodeFunctionData({ abi, functionName: method, args })
        ),
        revert: errorName,
      }
    throw new Error(
      "RPC did not establish the expected " + errorName + " revert"
    )
  }
  throw new Error("Expected rejection from " + method)
}
export async function enroll(
  ctx,
  deployment,
  state,
  { labelPrefix = "" } = {}
) {
  const { owner, db, config, client } = ctx
  const { identityRegistry, passportRegistry, vault } = deployment
  const issuer = state.role("issuer"),
    agent = state.role("agent")
  let rotation = null
  const [currentSigner] = await read(
    ctx,
    "identityRegistry",
    identityRegistry,
    "issuers",
    [issuerId]
  )
  if (currentSigner === zeroAddress) {
    rotation = await ownerTransaction(
      ctx,
      labelPrefix + "Authorize testnet attester",
      {
        to: identityRegistry,
        data: calldata(ctx, "identityRegistry", "rotateIssuer", [
          issuerId,
          issuer.address,
        ]),
      }
    )
  } else if (currentSigner !== issuer.address) {
    throw new Error("Configured attester differs from the deployed issuer")
  }
  const [signer, epoch] = await read(
    ctx,
    "identityRegistry",
    identityRegistry,
    "issuers",
    [issuerId],
    rotation?.blockNumber
  )
  if (signer !== issuer.address || signer === owner)
    throw new Error("Issuer binding differs")
  let issuance = state.get("issuance")
  const attemptKey = "enrollment-attempt-prefix:" + labelPrefix
  const previousPrefix = state.get(attemptKey) || labelPrefix
  const pendingEnrollment = ctx.queue.get(
    previousPrefix + "Enroll Guardian test agent"
  )
  const chainTime = (await client.getBlock()).timestamp
  if (
    enrollmentAttempt(
      issuance,
      epoch,
      chainTime,
      pendingEnrollment,
      labelPrefix
    ).refresh
  )
    issuance = null
  if (!issuance) {
    const session = readVerifiedSession(db, owner, config)
    const result = await lookupInWorker(process.cwd(), {
      address: session.address,
      network: config.identityNetwork,
      layer: config.identityLayer,
    })
    if (
      result.status !== "associated" ||
      !result.privateEvidence ||
      !/^[a-f0-9]{64}$/.test(result.evidenceDigest)
    )
      throw new Error("A fresh ME ID association is required for enrollment")
    const { privateEvidence, ...publicResult } = result
    const observation = {
      ...publicResult,
      address: owner,
      evidenceDigest: "0x" + result.evidenceDigest,
    }
    const checkedAt = BigInt(Math.floor(Date.parse(result.checkedAt) / 1000))
    const block = await client.getBlock()
    if (block.timestamp > checkedAt + 300n || checkedAt > block.timestamp + 60n)
      throw new Error("Chain and identity observation clocks differ")
    const issuedAt = checkedAt > block.timestamp ? checkedAt : block.timestamp
    const claim = {
      owner,
      claimType: ME_ID_PRESENT,
      issuerId,
      epoch,
      checkedAt,
      issuedAt,
      expiresAt: checkedAt + 3600n,
      nonce: nonce(),
      evidenceDigest: observation.evidenceDigest,
    }
    state.put("identity-evidence:" + result.evidenceDigest, privateEvidence)
    issuance = state.replace("issuance", {
      claim,
      observation,
      mandateExpiry: issuedAt + 7n * 86400n,
    })
  }
  if (!state.get(attemptKey) || !pendingEnrollment) {
    labelPrefix = `${labelPrefix}attempt ${issuance.claim.nonce} `
    state.replace(attemptKey, labelPrefix)
  } else {
    labelPrefix = previousPrefix
  }
  const { claim, observation, mandateExpiry } = issuance
  const sign = (c, account = issuer) =>
    account.signTypedData({
      domain: {
        name: "GuardianIdentityAttestation",
        version: "1",
        chainId: config.chainId,
        verifyingContract: identityRegistry,
      },
      types: claimTypes,
      primaryType: "Claim",
      message: c,
    })
  const enrollmentArgs = (c, s) => [
    vault,
    agent.address,
    BigInt(mandateExpiry),
    0n,
    c,
    s,
  ]
  const good = await sign(claim)
  const revoked = { ...claim, nonce: BigInt(claim.nonce) + 1n }
  const revokedHash = claimDigest(config.chainId, identityRegistry, revoked)
  const revocation = await ownerTransaction(
    ctx,
    labelPrefix + "Revoke test claim for enrollment check",
    {
      to: identityRegistry,
      data: calldata(ctx, "identityRegistry", "revokeClaim", [
        issuerId,
        epoch,
        revokedHash,
      ]),
    }
  )
  const args = enrollmentArgs(claim, good)
  const receipt = await ownerTransaction(
    ctx,
    labelPrefix + "Enroll Guardian test agent",
    {
      to: passportRegistry,
      data: calldata(ctx, "passportRegistry", "enroll", args),
    }
  )
  const { agentId } = eventArgs(
    ctx,
    "passportRegistry",
    passportRegistry,
    receipt,
    "AgentRegistered"
  )
  const mandate = await read(
    ctx,
    "passportRegistry",
    passportRegistry,
    "getMandate",
    [agentId],
    receipt.blockNumber
  )
  if (
    mandate.owner !== owner ||
    mandate.vault !== vault ||
    mandate.signer !== agent.address ||
    mandate.claimHash !==
      claimDigest(config.chainId, identityRegistry, claim) ||
    mandate.revoked
  )
    throw new Error("Enrolled mandate differs from signed claim")
  const probe = (c, s) =>
    expectRevert(ctx, {
      address: passportRegistry,
      contract: "passportRegistry",
      method: "enroll",
      args: enrollmentArgs(c, s),
      account: owner,
      blockNumber: receipt.blockNumber,
      errorName: "InvalidClaim",
    })
  const fresh = { ...claim, nonce: BigInt(claim.nonce) + 2n }
  // Prove the control succeeds at the same block as all four probes.
  await client.simulateContract({
    address: passportRegistry,
    abi: ctx.artifacts.passportRegistry.abi,
    functionName: "enroll",
    args: enrollmentArgs(fresh, await sign(fresh)),
    account: owner,
    blockNumber: receipt.blockNumber,
  })
  const expired = {
    ...fresh,
    checkedAt: BigInt(claim.checkedAt) - 3600n,
    issuedAt: BigInt(claim.checkedAt) - 3600n,
    expiresAt: BigInt(claim.checkedAt),
  }
  const negatives = {
    invalidSigner: await probe(fresh, await sign(fresh, agent)),
    replay: await probe(claim, good),
    expired: await probe(expired, await sign(expired)),
    revoked: await probe(revoked, await sign(revoked)),
  }
  state.replace("agentId", agentId)
  return {
    agentId,
    owner,
    issuer: issuer.address,
    claimHash: mandate.claimHash,
    observation,
    receipt: summary(receipt),
    rotation: rotation ? summary(rotation) : null,
    revocation: summary(revocation),
    negativeProbes: negatives,
  }
}
