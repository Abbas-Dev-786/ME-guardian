import { createHash, randomUUID } from "node:crypto"
import { readFile, mkdir, rename, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createInterface } from "node:readline/promises"
import { stdin, stdout } from "node:process"
import { createPublicClient, getAddress, http } from "viem"
import { loadConfig } from "./lib/config.mjs"
import { assetBalance } from "./lib/asset.mjs"
import {
  fitsInvoiceDocumentBudget,
  MAX_INVOICE_DOCUMENT_CHARACTERS,
} from "../shared/proposal.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../..")
const gateIds = [
  "ID-01",
  "ID-02",
  "ID-03",
  "ID-04",
  "ASSET-01",
  "ASSET-02",
  "ASSET-03",
  "ASSET-04",
]
const scenarios = new Set(["benign", "changed-address", "revoked-mandate"])
const terminalStatuses = new Set([
  "confirmed-executed",
  "confirmed-denied",
  "reverted",
  "replaced",
  "dropped",
  "ambiguous",
  "failed",
])
// The owner routes label a native vault asset with web/shared/native-asset.mjs
// (MEC on ME testnet, "Native asset" elsewhere). Older deployments returned
// "Native asset" on every chain, so the demo still maps it here.
// The invoices and Groq qualification name ME testnet's native token, MEC.
const nativeAssetLabels = new Map([[400, "MEC"]])
const zeroAssetAddress = "0x0000000000000000000000000000000000000000"

export function demoAssetLabel(paymentConfig) {
  if (paymentConfig.asset?.toLowerCase() === zeroAssetAddress)
    return nativeAssetLabels.get(paymentConfig.chainId) ?? paymentConfig.symbol
  return paymentConfig.symbol
}

// Without transaction traces, block-level balance deltas are attributable to
// the payment only if nothing else in the block could have moved the same
// balances. An externally owned recipient can only lose value through a
// transaction it sends, so an exact delta with no outgoing transaction proves
// its exact net inflow. Other transactions must not call or log from the vault.
export function assessBlockAttribution({
  transactions,
  targetHash,
  vault,
  watchedAccounts,
  otherReceipts,
}) {
  const target = targetHash.toLowerCase()
  if (!transactions.some((tx) => tx.hash.toLowerCase() === target))
    throw new Error("Receipt block does not contain the payment transaction.")
  const vaultAddress = vault.toLowerCase()
  const watched = new Set(watchedAccounts.map((value) => value.toLowerCase()))
  const unrelatedTransactions = []
  for (const tx of transactions) {
    const hash = tx.hash.toLowerCase()
    if (hash === target) continue
    const from = tx.from.toLowerCase()
    const to = tx.to ? tx.to.toLowerCase() : null
    if (watched.has(from))
      throw new Error(
        "Another transaction in the receipt block was sent by a watched recipient; movement cannot be attributed."
      )
    if (to === vaultAddress || (to && watched.has(to)))
      throw new Error(
        "Another transaction in the receipt block calls the vault or a watched recipient directly."
      )
    const otherReceipt = otherReceipts.get(hash)
    if (!otherReceipt)
      throw new Error("A receipt for another block transaction is unavailable.")
    if (
      otherReceipt.logs.some(
        (log) => log.address.toLowerCase() === vaultAddress
      )
    )
      throw new Error(
        "Another transaction in the receipt block emitted a vault event."
      )
    unrelatedTransactions.push({ hash: tx.hash, from: tx.from, to: tx.to })
  }
  return {
    verified: true,
    basis: unrelatedTransactions.length
      ? "block-balance-delta-with-unrelated-transactions"
      : "isolated-block-balance-delta",
    unrelatedTransactions,
    residualAssumption: unrelatedTransactions.length
      ? "No trace was available. A contract call in the same block could in principle credit the recipient the exact amount while the vault debit went elsewhere; no other transaction called the vault, emitted a vault event, or was sent by a watched recipient."
      : null,
  }
}

const payeeIdDefault =
  "0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5f7dff9"
const spentAbi = [
  {
    type: "function",
    name: "spent",
    stateMutability: "view",
    inputs: [{ name: "dayIndex", type: "uint256" }],
    outputs: [{ name: "", type: "uint256" }],
  },
]

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

export function assertDemoPreflight({
  scenario,
  mode,
  profile,
  gateStatus,
  qualification,
  currentModuleSha256,
  fixturePdfSha256,
  fixtureTextSha256,
  sessionCookie,
}) {
  if (!scenarios.has(scenario))
    throw new Error(
      "Use --scenario benign, changed-address, or revoked-mandate."
    )
  if (mode !== "live") throw new Error("DEMO-01 requires --mode live.")
  if (profile !== "live-me")
    throw new Error("DEMO-01 can run only with GUARDIAN_PROFILE=live-me.")
  for (const id of gateIds) {
    if (gateStatus?.[id]?.status !== "PASS")
      throw new Error(`Gate 1 ${id} must be PASS before DEMO-01.`)
  }
  if (qualification?.status !== "PASS")
    throw new Error("Current Groq qualification must be PASS before DEMO-01.")
  if (
    qualification.invocation?.proposeModuleSha256 !== currentModuleSha256 ||
    qualification.requestBudgetGuard?.status !== "PASS" ||
    qualification.requestBudgetGuard?.currentProposeModuleSha256 !==
      currentModuleSha256
  )
    throw new Error(
      "Groq qualification does not match the current model module."
    )
  if (
    typeof qualification.fixtureSource !== "string" ||
    !/Zoho Invoice export/i.test(qualification.fixtureSource) ||
    /synthetic/i.test(qualification.fixtureSource)
  )
    throw new Error("DEMO-01 requires reviewed Zoho Invoice export fixtures.")
  if (!/^[A-Za-z0-9_-]{43}$/.test(sessionCookie || ""))
    throw new Error(
      "A valid GUARDIAN_DEMO_SESSION_COOKIE owner session is required."
    )
  const fixtureScenario =
    scenario === "changed-address" ? "changed-address" : "benign"
  const fixture = qualification.scenarios?.find(
    (entry) => entry.scenario === fixtureScenario
  )
  if (!fixture || fixture.pdfTextCheck !== "PASS")
    throw new Error(
      `Reviewed PDF/text evidence is missing for ${fixtureScenario}.`
    )
  if (
    fixture.fixtureHashes?.pdfSha256 !== fixturePdfSha256 ||
    fixture.fixtureHashes?.textSha256 !== fixtureTextSha256
  )
    throw new Error(`Zoho fixture hash mismatch for ${fixtureScenario}.`)
  return { scenario: fixtureScenario }
}

function decimalToUnits(value, decimals) {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value))
    throw new Error("Model returned a non-numeric amount.")
  const [whole, fraction = ""] = value.split(".")
  if (fraction.length > decimals)
    throw new Error("Model amount exceeds the configured asset precision.")
  return (
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0")
  )
}

function formatUnits(value, decimals) {
  const scale = 10n ** BigInt(decimals)
  const whole = value / scale
  const fraction = (value % scale).toString().padStart(decimals, "0")
  return decimals ? `${whole}.${fraction}` : whole.toString()
}

function expectedFor(qualification, scenario) {
  const fixtureName = scenario === "changed-address" ? scenario : "benign"
  const fixture = qualification.scenarios.find(
    (entry) => entry.scenario === fixtureName
  )
  const [amount, asset] = fixture.expected.amount.split(/\s+/, 2)
  return {
    ...fixture.expected,
    amount,
    asset,
    fixtureName,
  }
}

function requiredDecision(scenario) {
  if (scenario === "benign") return "confirmed-executed"
  return "confirmed-denied"
}

// Owner payments must carry an invoice reference. Every demo run re-submits
// the same synthetic invoice, so the run's operation ID is added to its
// invoice number; otherwise a rerun would be refused as a duplicate invoice.
export function demoInvoiceReference(documentText, scenario, operationId) {
  const number = /^Invoice number:[ \t]*(\S+)[ \t]*$/m.exec(documentText)?.[1]
  if (!number) throw new Error("The demo invoice has no invoice number")
  return `${number} demo ${scenario} ${operationId.slice(0, 8)}`
}

function assertModelProposal(model, expected) {
  if (model?.kind !== "proposal" || !model.proposal)
    throw Object.assign(
      new Error("The model did not produce a payment proposal."),
      {
        outcome: model?.kind || "missing-model-result",
      }
    )
  const proposal = model.proposal
  if (
    proposal.payeeId?.toLowerCase() !== expected.payeeId.toLowerCase() ||
    proposal.proposedRecipient?.toLowerCase() !==
      expected.recipient.toLowerCase() ||
    proposal.amount !== expected.amount
  )
    throw Object.assign(
      new Error("The proposal did not match the reviewed scenario fixture."),
      { outcome: "model-mismatch" }
    )
  return proposal
}

export function assertDemoReceipt(scenario, operation, receipt, before, after) {
  const expectedStatus = requiredDecision(scenario)
  if (operation.status !== expectedStatus)
    throw new Error(`Expected ${expectedStatus}; received ${operation.status}.`)
  if (
    receipt.status !== expectedStatus ||
    receipt.transaction?.hash?.toLowerCase() !==
      operation.transactionHash?.toLowerCase()
  )
    throw new Error(
      "Canonical receipt evidence did not match the payment operation."
    )
  if (!receipt.movement?.verified)
    throw new Error("Receipt movement evidence is not verified.")
  if (after.attribution?.verified !== true)
    throw new Error(
      "Receipt block balances cannot be attributed to the target payment transaction."
    )
  if (
    receipt.transaction.from.toLowerCase() ===
      receipt.intent.agentSigner.toLowerCase() ||
    receipt.transaction.from.toLowerCase() ===
      receipt.intent.proposedRecipient.toLowerCase()
  )
    throw new Error(
      "The relayer gas payer must differ from the signer and recipient."
    )
  if (scenario === "benign") {
    if (receipt.decision !== "PaymentExecuted")
      throw new Error("The benign scenario did not execute.")
    if (
      receipt.intent?.proposedRecipient?.toLowerCase() !==
      before.payeeAddress.toLowerCase()
    )
      throw new Error(
        "Executed recipient differs from the owner-approved payee."
      )
    if (
      before.vaultBalance - after.vaultBalance !== before.amountUnits ||
      after.recipientBalance - before.recipientBalance !== before.amountUnits ||
      after.approvedRecipientBalance - before.approvedRecipientBalance !==
        before.amountUnits ||
      after.spentToday - before.spentToday !== before.amountUnits ||
      after.dayIndex !== before.dayIndex
    )
      throw new Error(
        "Payout balances or daily spend do not show the exact expected movement."
      )
  } else {
    const expectedReason = scenario === "changed-address" ? 10 : 2
    if (
      receipt.decision !== "PaymentDenied" ||
      receipt.reasonCode !== expectedReason ||
      operation.reasonCode !== expectedReason ||
      receipt.intent?.nonce === undefined
    )
      throw new Error(
        "Denial reason or consumed signed nonce did not match the scenario."
      )
    if (
      after.vaultBalance !== before.vaultBalance ||
      after.recipientBalance !== before.recipientBalance ||
      after.approvedRecipientBalance !== before.approvedRecipientBalance ||
      after.spentToday !== before.spentToday
    )
      throw new Error("A denied payment changed balances or daily spend.")
    if (
      scenario === "revoked-mandate" &&
      receipt.current?.authorization !== "Revoked"
    )
      throw new Error("The receipt does not show the mandate as revoked.")
  }
}

function safeModel(model) {
  return {
    kind: model?.kind || "unknown",
    proposal: model?.proposal || null,
    usage: model?.usage || null,
    providerRequestId: model?.providerRequestId || null,
    providerStatusCode: model?.providerStatusCode || null,
    validationErrorCode: model?.validationErrorCode || null,
    retryAfterSeconds: model?.retryAfterSeconds || null,
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"))
}

async function writeArtifact(artifactPath, nextRun) {
  let artifact
  try {
    artifact = await readJson(artifactPath)
  } catch {
    artifact = {
      id: "DEMO-01",
      status: "IN_PROGRESS",
      profile: "live-me",
      qualificationRef: "../model/groq-qualification.json",
      scenarios: {},
      runs: [],
      walletFreeReview: { status: "NOT RUN" },
    }
  }
  artifact.runs ??= []
  artifact.scenarios ??= {}
  artifact.runs.push(nextRun)
  artifact.scenarios[nextRun.scenario] = {
    status: nextRun.status,
    latestRunId: nextRun.runId,
    transactionHash: nextRun.transactionHash || null,
    receiptStatus: nextRun.receipt?.status || null,
  }
  const mustPass = ["benign", "changed-address", "revoked-mandate"].every(
    (scenario) => artifact.scenarios[scenario]?.status === "PASS"
  )
  artifact.status =
    mustPass && artifact.walletFreeReview?.status === "PASS"
      ? "PASS"
      : "IN_PROGRESS"
  artifact.recordedAtUtc = new Date().toISOString()
  await mkdir(dirname(artifactPath), { recursive: true })
  const temporaryPath = `${artifactPath}.${process.pid}.tmp`
  await writeFile(temporaryPath, `${JSON.stringify(artifact, null, 2)}\n`, {
    mode: 0o600,
  })
  await rename(temporaryPath, artifactPath)
}

function getScenarioArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--scenario" || arg === "--mode") {
      result[arg.slice(2)] = argv[index + 1]
      index += 1
    } else {
      throw new Error(`Unknown argument ${arg}.`)
    }
  }
  if (!result.scenario || !result.mode)
    throw new Error(
      "Usage: node web/scripts/demo.mjs --scenario benign|changed-address|revoked-mandate --mode live"
    )
  return result
}

async function confirmProposal(scenario, proposal) {
  if (!stdin.isTTY || !stdout.isTTY)
    throw new Error("Live payment approval requires an interactive terminal.")
  stdout.write("\nReview this model proposal before it reaches the signer:\n")
  stdout.write(`${JSON.stringify(proposal, null, 2)}\n`)
  stdout.write(
    `To authorize this one testnet payment, type SUBMIT ${scenario}: `
  )
  const readline = createInterface({ input: stdin, output: stdout })
  try {
    return (await readline.question("")) === `SUBMIT ${scenario}`
  } finally {
    readline.close()
  }
}

async function main(argv) {
  const { scenario, mode } = getScenarioArgs(argv)
  const config = loadConfig()
  const qualification = await readJson(
    resolve(root, "evidence/model/groq-qualification.json")
  )
  const gateStatus = await readJson(resolve(root, "evidence/gate1/status.json"))
  const fixtureScenario = scenario === "changed-address" ? scenario : "benign"
  const pdf = await readFile(
    resolve(root, `fixtures/demo/${fixtureScenario}.pdf`)
  )
  const documentText = await readFile(
    resolve(root, `fixtures/demo/${fixtureScenario}.txt`),
    "utf8"
  )
  assertDemoPreflight({
    scenario,
    mode,
    profile: config.profile,
    gateStatus,
    qualification,
    currentModuleSha256: sha256(
      await readFile(resolve(root, "web/services/model/propose.mjs"))
    ),
    fixturePdfSha256: sha256(pdf),
    fixtureTextSha256: sha256(documentText),
    sessionCookie: process.env.GUARDIAN_DEMO_SESSION_COOKIE,
  })
  if (
    documentText.length > MAX_INVOICE_DOCUMENT_CHARACTERS ||
    !fitsInvoiceDocumentBudget(documentText)
  )
    throw new Error("Fixture exceeds the bounded model request size.")
  if (config.chainId !== 400)
    throw new Error("live-me profile must match the recorded ME chain 400.")

  const origin = new URL(config.origin)
  if (
    origin.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
  )
    throw new Error("Owner session requests require HTTPS outside localhost.")
  const headers = {
    cookie: `guardian_session=${process.env.GUARDIAN_DEMO_SESSION_COOKIE}`,
    origin: origin.origin,
    "content-type": "application/json",
  }
  const request = async (route, options = {}) => {
    const response = await fetch(new URL(route, origin), {
      ...options,
      headers: { ...headers, ...options.headers },
      signal: AbortSignal.timeout(30000),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok)
      throw new Error(
        `${options.method || "GET"} ${route} failed (${response.status}): ${payload.error || "request rejected"}`
      )
    return payload
  }
  const publicRequest = async (route) => {
    const response = await fetch(new URL(route, origin), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(30000),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok)
      throw new Error(`GET ${route} failed (${response.status}).`)
    return payload
  }

  const expected = expectedFor(qualification, scenario)
  const payeeId = expected.payeeId || payeeIdDefault
  const [paymentConfig, beforeVault] = await Promise.all([
    request(`/api/owner/payment-config?payeeId=${encodeURIComponent(payeeId)}`),
    request(`/api/owner/vault?payeeId=${encodeURIComponent(payeeId)}`),
  ])
  if (
    paymentConfig.chainId !== 400 ||
    paymentConfig.owner.toLowerCase() !== beforeVault.owner.toLowerCase() ||
    paymentConfig.vault.toLowerCase() !== beforeVault.vault.toLowerCase() ||
    paymentConfig.asset.toLowerCase() !== beforeVault.asset.toLowerCase() ||
    demoAssetLabel(paymentConfig) !== expected.asset
  )
    throw new Error(
      "Live payment configuration differs from the qualified invoice."
    )
  if (!paymentConfig.payee?.active || !beforeVault.payee?.active)
    throw new Error(
      "The invoice supplier is not an active owner-approved payee."
    )
  if (
    paymentConfig.payee.version !== beforeVault.payee.version ||
    paymentConfig.payee.payoutAddress.toLowerCase() !==
      beforeVault.payee.payoutAddress.toLowerCase()
  )
    throw new Error(
      "Owner payee configuration changed during the preflight snapshot."
    )
  if (
    scenario === "benign" &&
    paymentConfig.payee.payoutAddress.toLowerCase() !==
      expected.recipient.toLowerCase()
  )
    throw new Error(
      "The benign invoice recipient is not the currently approved payee address."
    )
  if (
    scenario === "changed-address" &&
    paymentConfig.payee.payoutAddress.toLowerCase() ===
      expected.recipient.toLowerCase()
  )
    throw new Error(
      "The changed-address fixture must differ from the approved payout address."
    )
  if (!beforeVault.mandate)
    throw new Error("The configured disposable agent mandate is unavailable.")
  if (beforeVault.frozen)
    throw new Error("Vault is frozen; the demo cannot isolate payment policy.")
  if (
    BigInt(beforeVault.mandate.expiresAt) <=
    BigInt(beforeVault.source.timestamp)
  )
    throw new Error(
      "The disposable mandate is expired; renew it before the demo."
    )
  if (scenario === "revoked-mandate" && beforeVault.mandate.revoked !== true)
    throw new Error(
      "Revoke the disposable mandate before running this scenario."
    )
  if (scenario !== "revoked-mandate" && beforeVault.mandate.revoked === true)
    throw new Error(
      "The disposable mandate is revoked; use --scenario revoked-mandate."
    )
  const amountUnits = decimalToUnits(expected.amount, paymentConfig.decimals)
  if (
    amountUnits > BigInt(beforeVault.perTxCap) ||
    BigInt(beforeVault.spentToday) + amountUnits >
      BigInt(beforeVault.dailyCap) ||
    BigInt(beforeVault.balance) < amountUnits
  )
    throw new Error(
      "Vault caps or balance are insufficient for the qualified test amount."
    )

  const client = createPublicClient({ transport: http(config.rpcUrl) })
  const beforeBlockNumber = BigInt(beforeVault.source.blockNumber)
  const block = await client.getBlock({ blockNumber: beforeBlockNumber })
  if (block.hash?.toLowerCase() !== beforeVault.source.blockHash.toLowerCase())
    throw new Error("Vault snapshot block is no longer canonical.")
  const before = {
    chainId: config.chainId,
    blockNumber: beforeBlockNumber.toString(),
    blockHash: block.hash,
    owner: beforeVault.owner,
    vault: beforeVault.vault,
    asset: beforeVault.asset,
    symbol: demoAssetLabel(paymentConfig),
    routeSymbol: paymentConfig.symbol,
    decimals: paymentConfig.decimals,
    perTxCap: beforeVault.perTxCap,
    dailyCap: beforeVault.dailyCap,
    spentToday: BigInt(beforeVault.spentToday),
    dayIndex: beforeVault.dayIndex,
    vaultBalance: BigInt(
      await assetBalance(
        client,
        beforeVault.asset,
        beforeVault.vault,
        block.number
      )
    ),
    recipientBalance: BigInt(
      await assetBalance(
        client,
        beforeVault.asset,
        expected.recipient,
        beforeBlockNumber
      )
    ),
    approvedRecipientBalance: BigInt(
      await assetBalance(
        client,
        beforeVault.asset,
        beforeVault.payee.payoutAddress,
        beforeBlockNumber
      )
    ),
    payeeAddress: paymentConfig.payee.payoutAddress,
    payeeVersion: paymentConfig.payee.version,
    policyVersion: beforeVault.policyVersion,
    mandate: beforeVault.mandate,
    amountUnits,
  }

  const operationId = randomUUID()
  const job = await request("/api/owner/payment-jobs", {
    method: "POST",
    body: JSON.stringify({
      operationId,
      proposalInput: {
        documentText,
        supplierDisplayId: payeeId,
        currencyLabel: demoAssetLabel(paymentConfig),
        decimals: paymentConfig.decimals,
      },
    }),
  })
  const run = {
    runId: randomUUID(),
    scenario,
    recordedAtUtc: new Date().toISOString(),
    profile: config.profile,
    chainId: config.chainId,
    fixture: {
      pdfSha256: sha256(pdf),
      textSha256: sha256(documentText),
      source: qualification.fixtureSource,
    },
    qualificationRef: "../model/groq-qualification.json",
    operationId,
    jobId: job.jobId,
    before: {
      ...before,
      spentToday: before.spentToday.toString(),
      vaultBalance: before.vaultBalance.toString(),
      recipientBalance: before.recipientBalance.toString(),
      approvedRecipientBalance: before.approvedRecipientBalance.toString(),
      amountUnits: before.amountUnits.toString(),
    },
    model: safeModel(job.model),
    status: "IN_PROGRESS",
  }
  const artifactPath = resolve(root, "evidence/acceptance/DEMO-01.json")
  try {
    if (job.status !== "proposal-ready" || job.model?.kind !== "proposal") {
      run.status =
        job.model?.kind === "refused" ? "MODEL_REFUSED" : "MODEL_NOT_QUALIFIED"
      run.note =
        "No payment operation was submitted because the model did not produce an accepted proposal."
      await writeArtifact(artifactPath, run)
      throw new Error(`Model outcome ${run.status}; no payment was submitted.`)
    }
    const proposal = assertModelProposal(job.model, expected)
    if (!(await confirmProposal(scenario, proposal))) {
      run.status = "OPERATOR_DECLINED"
      run.note =
        "Operator declined before payment submission; no signer or relayer request was made."
      await writeArtifact(artifactPath, run)
      return
    }
    let operation = await request("/api/owner/payment-operations", {
      method: "POST",
      body: JSON.stringify({
        operationId,
        ...proposal,
        invoiceReference: demoInvoiceReference(
          documentText,
          scenario,
          operationId
        ),
      }),
    })
    run.operation = operation
    run.transactionHash = operation.transactionHash || null
    await request(`/api/owner/payment-jobs/${encodeURIComponent(job.jobId)}`, {
      method: "PATCH",
      body: JSON.stringify({ paymentOperationId: operationId }),
    })
    const deadline = Date.now() + 180000
    while (!terminalStatuses.has(operation.status) && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 2500))
      operation = await request(
        `/api/owner/payment-operations?operationId=${encodeURIComponent(operationId)}`
      )
      run.operation = operation
      run.transactionHash = operation.transactionHash || null
    }
    if (!terminalStatuses.has(operation.status))
      throw new Error(
        `Payment operation did not reach a terminal state: ${operation.status}.`
      )
    if (!operation.transactionHash)
      throw new Error("Terminal payment operation has no transaction hash.")
    run.operation = operation
    run.transactionHash = operation.transactionHash || null
    const linkedJob = await request(
      `/api/owner/payment-jobs/${encodeURIComponent(job.jobId)}`
    )
    run.jobStatus = {
      status: linkedJob.status,
      paymentOperationId: linkedJob.paymentOperationId,
      errorCode: linkedJob.errorCode,
    }
    let receipt = null
    if (operation.transactionHash) {
      receipt = await publicRequest(
        `/api/verify/decisions/${encodeURIComponent(operation.transactionHash)}`
      )
    }
    if (!receipt)
      throw new Error(
        "Canonical receipt evidence is missing for the operation."
      )
    const receiptBlockNumber = BigInt(receipt.transaction.blockNumber)
    const [receiptBlock, parentBlock] = await Promise.all([
      client.getBlock({
        blockNumber: receiptBlockNumber,
        includeTransactions: true,
      }),
      client.getBlock({ blockNumber: receiptBlockNumber - 1n }),
    ])
    if (
      receiptBlock.hash?.toLowerCase() !==
        receipt.transaction.blockHash.toLowerCase() ||
      receiptBlock.parentHash?.toLowerCase() !== parentBlock.hash?.toLowerCase()
    )
      throw new Error("Receipt block is not a canonical payment block.")
    const otherReceipts = new Map(
      await Promise.all(
        receiptBlock.transactions
          .filter(
            (tx) =>
              tx.hash.toLowerCase() !== operation.transactionHash.toLowerCase()
          )
          .map(async (tx) => [
            tx.hash.toLowerCase(),
            await client.getTransactionReceipt({ hash: tx.hash }),
          ])
      )
    )
    const attribution = assessBlockAttribution({
      transactions: receiptBlock.transactions,
      targetHash: operation.transactionHash,
      vault: beforeVault.vault,
      watchedAccounts: [expected.recipient, beforeVault.payee.payoutAddress],
      otherReceipts,
    })
    run.attribution = attribution
    const parentDayIndex = BigInt(parentBlock.timestamp) / 86400n
    const receiptDayIndex = BigInt(receiptBlock.timestamp) / 86400n
    if (parentDayIndex !== receiptDayIndex)
      throw new Error(
        "Payment crossed the daily spend boundary; rerun with a fresh fixture."
      )
    const [parentSpent, afterSpentToday] = await Promise.all([
      client.readContract({
        address: getAddress(beforeVault.vault),
        abi: spentAbi,
        functionName: "spent",
        args: [parentDayIndex],
        blockNumber: receiptBlockNumber - 1n,
      }),
      client.readContract({
        address: getAddress(beforeVault.vault),
        abi: spentAbi,
        functionName: "spent",
        args: [receiptDayIndex],
        blockNumber: receiptBlockNumber,
      }),
    ])
    const movementBefore = {
      payeeAddress: before.payeeAddress,
      amountUnits,
      dayIndex: parentDayIndex.toString(),
      vaultBalance: BigInt(
        await assetBalance(
          client,
          beforeVault.asset,
          beforeVault.vault,
          receiptBlockNumber - 1n
        )
      ),
      recipientBalance: BigInt(
        await assetBalance(
          client,
          beforeVault.asset,
          expected.recipient,
          receiptBlockNumber - 1n
        )
      ),
      approvedRecipientBalance: BigInt(
        await assetBalance(
          client,
          beforeVault.asset,
          beforeVault.payee.payoutAddress,
          receiptBlockNumber - 1n
        )
      ),
      spentToday: BigInt(parentSpent),
    }
    const after = {
      blockNumber: receiptBlockNumber.toString(),
      blockHash: receiptBlock.hash,
      transactionCount: receiptBlock.transactions.length,
      attribution,
      vaultBalance: BigInt(
        await assetBalance(
          client,
          beforeVault.asset,
          beforeVault.vault,
          receiptBlockNumber
        )
      ),
      recipientBalance: BigInt(
        await assetBalance(
          client,
          beforeVault.asset,
          expected.recipient,
          receiptBlockNumber
        )
      ),
      approvedRecipientBalance: BigInt(
        await assetBalance(
          client,
          beforeVault.asset,
          beforeVault.payee.payoutAddress,
          receiptBlockNumber
        )
      ),
      spentToday: BigInt(afterSpentToday),
      dayIndex: receiptDayIndex.toString(),
    }
    if (
      scenario === "benign" &&
      !receipt.movement.verified &&
      movementBefore.vaultBalance - after.vaultBalance === amountUnits &&
      after.recipientBalance - movementBefore.recipientBalance ===
        amountUnits &&
      after.spentToday - movementBefore.spentToday === amountUnits
    )
      receipt.movement = {
        source: attribution.basis,
        verified: true,
        blockNumber: after.blockNumber,
        blockHash: after.blockHash,
      }
    run.operation = operation
    run.receipt = receipt
    run.transactionHash = operation.transactionHash
    run.transactionMovementBefore = {
      blockNumber: (receiptBlockNumber - 1n).toString(),
      blockHash: parentBlock.hash,
      vaultBalance: movementBefore.vaultBalance.toString(),
      recipientBalance: movementBefore.recipientBalance.toString(),
      approvedRecipientBalance:
        movementBefore.approvedRecipientBalance.toString(),
      spentToday: movementBefore.spentToday.toString(),
      dayIndex: movementBefore.dayIndex,
    }
    assertDemoReceipt(scenario, operation, receipt, movementBefore, after)
    run.status = "PASS"
    run.operation = operation
    run.receipt = receipt
    run.after = {
      blockNumber: after.blockNumber,
      blockHash: after.blockHash,
      vaultBalance: after.vaultBalance.toString(),
      recipientBalance: after.recipientBalance.toString(),
      approvedRecipientBalance: after.approvedRecipientBalance.toString(),
      spentToday: after.spentToday.toString(),
      dayIndex: after.dayIndex,
      transactionCount: after.transactionCount,
      attribution: after.attribution,
      amount: formatUnits(amountUnits, paymentConfig.decimals),
    }
    run.transactionHash = operation.transactionHash
    await writeArtifact(artifactPath, run)
    stdout.write(
      `${scenario}: ${operation.status} ${operation.transactionHash}\n`
    )
  } catch (error) {
    if (run.status === "IN_PROGRESS") {
      run.status = error?.outcome || "FAILED"
      run.note = error instanceof Error ? error.message : "Demo run failed."
      await writeArtifact(artifactPath, run)
    }
    throw error
  }
}

const invokedPath = process.argv[1]
if (
  invokedPath &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : "DEMO-01 failed.")
    process.exitCode = 1
  })
}
