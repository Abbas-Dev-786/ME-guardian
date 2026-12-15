import {
  keccak256,
  parseEventLogs,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem"
import {
  paymentIntentTypes,
  paymentIntentDigest,
} from "../../shared/typed-data.mjs"
import { assetBalance } from "./asset.mjs"
import {
  calldata,
  confirmed,
  ownerTransaction,
  read,
  summary,
} from "./deploy.mjs"
import { eventArgs, expectRevert, nonce } from "./enrollment.mjs"
import { readHubFee, relayFunding } from "./me-fees.mjs"

const depositAmount = 10n ** 15n
const paymentAmount = depositAmount / 4n
const payeeId = keccak256(stringToHex("Guardian Phase 1 synthetic payee"))
const purposeHash = keccak256(stringToHex("Phase 1 test payment"))

function transfers(frame, result = []) {
  if (!frame || frame.error) return result
  if (frame.type === "CALL" && BigInt(frame.value || 0) > 0n)
    result.push({
      from: frame.from?.toLowerCase(),
      to: frame.to?.toLowerCase(),
      amount: BigInt(frame.value),
    })
  for (const child of frame.calls || []) transfers(child, result)
  return result
}

export async function nativeMovement(ctx, receipt, from, to, amount) {
  const { client } = ctx
  const number = receipt.blockNumber
  const [before, after] = await Promise.all([
    client.getBlock({ blockNumber: number - 1n }),
    client.getBlock({ blockNumber: number }),
  ])
  if (
    after.hash !== receipt.blockHash ||
    after.parentHash !== before.hash ||
    !after.transactions.includes(receipt.transactionHash)
  )
    throw new Error("Receipt is not in the canonical block")
  let attribution = "isolated receipt block"
  const hubFee =
    ctx.config.profile === "live-me" ? await readHubFee(receipt) : null
  let transactionMovementVerified = true
  if (
    after.transactions.length !== 1 ||
    (hubFee && hubFee.hubTransactions !== 1)
  ) {
    let frame
    let traceUnavailable = false
    try {
      frame = await client.request({
        method: "debug_traceTransaction",
        params: [receipt.transactionHash, { tracer: "callTracer" }],
      })
    } catch (error) {
      if (error.code !== -32601) throw error
      traceUnavailable = true
    }
    if (traceUnavailable && amount === 0n) {
      const transaction = await client.getTransaction({
        hash: receipt.transactionHash,
      })
      if (
        transaction.to?.toLowerCase() !== from.toLowerCase() ||
        transaction.value !== 0n
      )
        throw new Error(
          "Untraced zero-movement transaction is not a vault call"
        )
      if (receipt.status === "reverted") {
        if (receipt.logs.length !== 0)
          throw new Error("Reverted zero-movement receipt contains logs")
        attribution =
          "canonical reverted vault call; EVM rollback proves no movement (ME Hub trace RPC unavailable)"
      } else {
        const vaultLogs = receipt.logs.filter(
          (log) => log.address.toLowerCase() === from.toLowerCase()
        )
        const denied = parseEventLogs({
          abi: ctx.artifacts.vault.abi,
          logs: vaultLogs,
          eventName: "PaymentDenied",
        })
        const executed = parseEventLogs({
          abi: ctx.artifacts.vault.abi,
          logs: vaultLogs,
          eventName: "PaymentExecuted",
        })
        if (denied.length !== 1 || executed.length !== 0)
          throw new Error(
            "Untraced zero-movement receipt is not a payment denial"
          )
        attribution =
          "canonical PaymentDenied receipt; no transfer path executed (ME Hub trace RPC unavailable)"
      }
      transactionMovementVerified = false
    } else {
      if (
        !frame ||
        frame.error ||
        frame.type !== "CALL" ||
        frame.from?.toLowerCase() !== receipt.from.toLowerCase() ||
        frame.to?.toLowerCase() !== receipt.to.toLowerCase()
      )
        throw new Error("Committed call trace unavailable")
      const related = transfers(frame).filter((t) =>
        [t.from, t.to].some((a) =>
          [from.toLowerCase(), to.toLowerCase()].includes(a)
        )
      )
      if (
        amount === 0n
          ? related.length !== 0
          : related.length !== 1 ||
            related[0].from !== from.toLowerCase() ||
            related[0].to !== to.toLowerCase() ||
            related[0].amount !== amount
      )
        throw new Error("Trace does not establish exact movement")
      attribution = "canonical receipt and committed call trace"
    }
  }
  if (!hubFee && receipt.effectiveGasPrice == null)
    throw new Error("Gas price unavailable")
  const fee = hubFee?.fee ?? receipt.gasUsed * receipt.effectiveGasPrice
  const balances = await Promise.all(
    [from, to].map(async (address) => {
      const [pre, post] = await Promise.all([
        assetBalance(client, zeroAddress, address, before.number),
        assetBalance(client, zeroAddress, address, after.number),
      ])
      return { address, pre, post, delta: post - pre }
    })
  )
  const gasFor = (a) =>
    a.toLowerCase() === receipt.from.toLowerCase() ? fee : 0n
  if (
    (transactionMovementVerified &&
      balances[0].delta !== -amount - gasFor(from)) ||
    (transactionMovementVerified && balances[1].delta !== amount - gasFor(to))
  )
    throw new Error("Native base-unit balance deltas do not reconcile with gas")
  if ((await client.getBlock({ blockNumber: number })).hash !== after.hash)
    throw new Error("Movement block was reorganized")
  return {
    asset: "ME Hub testnet native",
    decimals: 18,
    baseUnits: amount,
    attribution,
    feePayer: receipt.from,
    fee,
    hubFee,
    balanceDeltaScope: transactionMovementVerified
      ? "receipt transaction"
      : "canonical block aggregate; transaction no-movement path verified by receipt",
    before: { number: before.number, hash: before.hash },
    after: { number, hash: after.hash, transactions: after.transactions },
    balances,
    receipt: summary(receipt),
  }
}

export async function relay(ctx, state, relayer, label, to, data) {
  let saved = await state.get(label)
  if (!saved) {
    const gas = await ctx.client.estimateGas({
      account: relayer.address,
      to,
      data,
    })
    const gasPrice = await ctx.client.getGasPrice()
    const count = await ctx.client.getTransactionCount({
      address: relayer.address,
      blockTag: "pending",
    })
    const raw = await relayer.signTransaction({
      type: "legacy",
      chainId: ctx.config.chainId,
      to,
      data,
      value: 0n,
      gasPrice,
      gas: (gas * 12n) / 10n,
      nonce: count,
    })
    saved = await state.put(label, {
      raw,
      hash: keccak256(raw),
      transaction: {
        from: relayer.address,
        nonce: toHex(count),
        to,
        data,
        value: "0x0",
      },
    })
  }
  if (saved.transaction.data !== data || saved.transaction.to !== to)
    throw new Error("Saved relay payload differs")
  let existing
  try {
    existing = await ctx.client.getTransaction({ hash: saved.hash })
  } catch (error) {
    if (error.name !== "TransactionNotFoundError") throw error
  }
  if (!existing)
    await ctx.client.sendRawTransaction({ serializedTransaction: saved.raw })
  return confirmed(ctx, saved.hash, saved.transaction)
}

export async function custody(id, ctx, d, state, { labelPrefix = "" } = {}) {
  const { owner, client } = ctx
  const { vault } = d
  const write = (label, fn, args, value = 0n) =>
    ownerTransaction(ctx, labelPrefix + label, {
      to: vault,
      data: calldata(ctx, "vault", fn, args),
      value,
    })
  if (id === "ASSET-02") {
    const receipt = await write(
      "Deposit 0.001 test MEC",
      "depositNative",
      [],
      depositAmount
    )
    return {
      funding: "Configured owner wallet on ME Hub testnet",
      movement: await nativeMovement(ctx, receipt, owner, vault, depositAmount),
    }
  }
  const agentId = BigInt((await state.get("agentId")) || 0)
  if (!agentId) throw new Error("Verified enrollment required")
  const agent = await state.role("agent"),
    relayer = await state.role("relayer"),
    recipient = (await state.role("payee")).address
  const savedRelay = await state.get(labelPrefix + id + ":relay")
  const relayReceipt = savedRelay
    ? await confirmed(ctx, savedRelay.hash, savedRelay.transaction)
    : null
  const mandate = await read(
    ctx,
    "passportRegistry",
    d.passportRegistry,
    "getMandate",
    [agentId],
    relayReceipt?.blockNumber
  )
  if (
    mandate.owner !== owner ||
    mandate.signer !== agent.address ||
    mandate.vault !== vault ||
    mandate.revoked
  )
    throw new Error("Unexpected mandate")
  const payment = id === "ASSET-03"
  let freeze, policy, approval, funding
  if (payment) {
    policy = await write("Set Phase 1 spending caps", "setSpendingCaps", [
      paymentAmount,
      depositAmount,
    ])
    const approvalAbi = ctx.artifacts.vault.abi.find(
      (item) => item.type === "function" && item.name === "approvePayee"
    )
    const approvalArgs = [payeeId, recipient, purposeHash]
    if (approvalAbi?.inputs.length === 5) {
      const key = labelPrefix + id + ":approvalParameters"
      let parameters = await state.get(key)
      if (!parameters) {
        const block = await client.getBlock()
        const payee = await read(
          ctx,
          "vault",
          vault,
          "approvedPayees",
          [payeeId],
          block.number
        )
        if (payee[2]) throw new Error("Synthetic payee is already active")
        parameters = await state.put(key, {
          version: payee[1].toString(),
          deadline: (block.timestamp + 3600n).toString(),
        })
      }
      approvalArgs.push(BigInt(parameters.version), BigInt(parameters.deadline))
    }
    approval = await write(
      "Approve synthetic test payee",
      "approvePayee",
      approvalArgs
    )
    const budget = BigInt(
      (await state.get("relayGasBudget")) ||
        (await state.put(
          "relayGasBudget",
          relayFunding(
            await client.getGasPrice(),
            ctx.config.profile === "live-me"
          )
        ))
    )
    if (budget <= 0n || budget > 10n ** 17n)
      throw new Error("Relayer funding exceeds the 0.1 test MEC ceiling")
    funding = await ownerTransaction(
      ctx,
      labelPrefix + "Fund testnet payout relayer gas",
      {
        to: relayer.address,
        value: budget,
      }
    )
  } else freeze = await write("Freeze Guardian vault", "setFrozen", [true])
  let intent = await state.get("intent:" + id)
  if (!intent) {
    const block = await client.getBlock()
    const payee = await read(
      ctx,
      "vault",
      vault,
      "approvedPayees",
      [payeeId],
      block.number
    )
    if (
      payee[0] !== recipient ||
      !payee[2] ||
      mandate.expiresAt <= block.timestamp ||
      (await read(ctx, "vault", vault, "frozen", [], block.number)) === payment
    )
      throw new Error("Payee, mandate or freeze state differs")
    const policyVersion = await read(
      ctx,
      "vault",
      vault,
      "policyVersion",
      [],
      block.number
    )
    intent = await state.put("intent:" + id, {
      agentId,
      agentSigner: agent.address,
      asset: zeroAddress,
      payeeId,
      payeeVersion: payee[1],
      proposedRecipient: recipient,
      amount: paymentAmount,
      nonce: nonce(),
      deadline: block.timestamp + 1200n,
      policyVersion,
      purposeHash,
    })
  }
  const signature = await agent.signTypedData({
    domain: {
      name: "GuardianVault",
      version: "1",
      chainId: ctx.config.chainId,
      verifyingContract: vault,
    },
    types: paymentIntentTypes,
    primaryType: "PaymentIntent",
    message: intent,
  })
  const r = await relay(
    ctx,
    state,
    relayer,
    labelPrefix + id + ":relay",
    vault,
    calldata(ctx, "vault", "requestPayment", [intent, signature])
  )
  const digest = paymentIntentDigest(ctx.config.chainId, vault, intent)
  const event = eventArgs(
    ctx,
    "vault",
    vault,
    r,
    payment ? "PaymentExecuted" : "PaymentDenied"
  )
  if (
    event.requestHash !== digest ||
    !(await read(
      ctx,
      "vault",
      vault,
      "usedNonces",
      [agentId, BigInt(intent.nonce)],
      r.blockNumber
    ))
  )
    throw new Error("Decision or nonce mismatch")
  if (payment) {
    if (
      event.amount !== paymentAmount ||
      event.payout !== recipient ||
      event.payeeId !== payeeId
    )
      throw new Error("Unexpected payout")
    return {
      agentId,
      policy: summary(policy),
      approval: summary(approval),
      relayerFunding: summary(funding),
      intentDigest: digest,
      movement: await nativeMovement(ctx, r, vault, recipient, paymentAmount),
    }
  }
  const deniedBlock = await client.getBlock({ blockNumber: r.blockNumber })
  const decision = eventArgs(ctx, "vault", vault, r, "PaymentDecisionContext")
  const atDenial = (method, args = []) =>
    read(ctx, "vault", vault, method, args, r.blockNumber)
  const [perTxCap, dailyCap, spent, quarantined] = await Promise.all([
    atDenial("perTxCap"),
    atDenial("dailyCap"),
    atDenial("spent", [deniedBlock.timestamp / 86400n]),
    read(
      ctx,
      "identityRegistry",
      d.identityRegistry,
      "isEpochQuarantined",
      [mandate.issuerId, mandate.epoch],
      r.blockNumber
    ),
  ])
  if (
    event.reasonCode !== 1 ||
    event.agentId !== agentId ||
    decision.requestHash !== digest ||
    !decision.payeeActive ||
    decision.recordedPayout !== recipient ||
    decision.payeeVersion !== BigInt(intent.payeeVersion) ||
    decision.policyVersion !== BigInt(intent.policyVersion) ||
    paymentAmount > perTxCap ||
    spent + paymentAmount > dailyCap ||
    quarantined ||
    BigInt(intent.deadline) <= deniedBlock.timestamp ||
    mandate.expiresAt <= deniedBlock.timestamp
  )
    throw new Error("Expected a fresh frozen denial")
  const denial = await nativeMovement(ctx, r, vault, recipient, 0n)
  const remaining = denial.balances[0].post
  if (remaining !== depositAmount - paymentAmount)
    throw new Error("Unexpected amount remaining for recovery")
  const negative = await expectRevert(ctx, {
    address: vault,
    contract: "vault",
    method: "recover",
    args: [owner, remaining],
    account: relayer.address,
    blockNumber: r.blockNumber,
    errorName: "Unauthorized",
  })
  const recovery = await write(
    "Recover remaining test MEC to owner",
    "recover",
    [owner, remaining]
  )
  const recovered = eventArgs(ctx, "vault", vault, recovery, "OwnerRecovered")
  if (
    recovered.asset !== zeroAddress ||
    recovered.recipient !== owner ||
    recovered.amount !== remaining
  )
    throw new Error("Unexpected recovery event")
  return {
    agentId,
    freeze: await nativeMovement(ctx, freeze, vault, recipient, 0n),
    denial,
    decision: {
      intentDigest: digest,
      policyVersion: decision.policyVersion,
      payeeVersion: decision.payeeVersion,
      perTxCap,
      dailyCap,
      spent,
    },
    reasonCode: event.reasonCode,
    consumedNonce: intent.nonce,
    unauthorizedRecovery: negative,
    recovery: await nativeMovement(ctx, recovery, vault, owner, remaining),
  }
}
