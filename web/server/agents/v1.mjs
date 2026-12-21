import { getAddress } from "viem"
import { clientBudgetKey } from "../client-key.mjs"
import { consumeBudget } from "../identity/lookup-budget.mjs"
import { d1OwnerDatabase } from "../owner-state.mjs"
import { createChainClient } from "../vaults/access.mjs"
import { selectedAgent } from "../vaults/agents.mjs"
import { activeOf } from "../vaults/mandates.mjs"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "../vaults/platform.mjs"
import {
  awaitingAgentSignature,
  getCloudflarePayment,
  mandatesForAccess,
} from "../payments/cloudflare-owner-route.mjs"
import {
  AgentRequestRejected,
  handleAgentPaymentRequest,
} from "../payments/agent-request.mjs"
import {
  SignatureRejected,
  submitAgentSignature,
} from "../payments/agent-signature.mjs"
import { callJobsBinding } from "../payments/jobs-binding.mjs"
import { proposalInputProblem } from "../payments/proposal-input.mjs"
import { CredentialError, authenticateAgent } from "./credentials.mjs"

// Guardian agent API, version 1 (docs/agent-api.md, openapi.yaml).
// Every route needs an agent credential with the route's scope, and the
// credential's agent must still be the vault's selected and only active
// mandate on chain. Payments also need the agent key's own signatures. The
// routes run the same code as the owner page: preparation, policy, signer
// boundary, relayer, reconciliation and the platform stop switch.

export const API_VERSION = "1"
const NETWORK_REQUESTS_PER_MINUTE = 30

const CODES = {
  400: "invalid_request",
  401: "credential_invalid",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "too_large",
  429: "rate_limited",
  503: "unavailable",
}

export function respond(body, status = 200) {
  const payload =
    status >= 400 && !body.code
      ? { ...body, code: CODES[status] || "error" }
      : body
  return Response.json(payload, {
    status,
    headers: {
      "Cache-Control": "no-store, private",
      "Guardian-Api-Version": API_VERSION,
    },
  })
}

export const fail = (status, error, code) => respond({ error, code }, status)

// Re-issues a Response from the shared payment code with the v1 headers and
// an error code.
async function rewrap(response) {
  const body = await response.json().catch(() => ({}))
  return respond(body, response.status)
}

async function readJson(request, limit) {
  const text = await request.text()
  if (text.length > limit)
    throw new CredentialError("Request too large", 413, "too_large")
  try {
    return JSON.parse(text)
  } catch {
    throw new CredentialError("Invalid JSON", 400, "invalid_request")
  }
}

async function limitNetwork(db, request, now) {
  if (
    !(await consumeBudget(
      db,
      clientBudgetKey(request, "agent-ip"),
      now,
      NETWORK_REQUESTS_PER_MINUTE
    ))
  )
    throw new CredentialError(
      "Too many requests. Try again in a minute.",
      429,
      "rate_limited"
    )
}

// The vault access a credential grants, checked on chain: the vault is a
// factory vault owned by the credential's owner, and the credential's agent
// is the selected, only active mandate with the same signer.
export async function credentialAccess({ env, config, credential, client }) {
  const db = env.GUARDIAN_IDENTITY_DB
  if ((await client.getChainId()) !== config.chainId)
    throw new Error("Configured RPC chain mismatch")
  const platform = platformFromEnvironment(env, config.chainId)
  let tenant
  try {
    tenant = await verifyTenantVault(client, platform, credential.vault)
  } catch (error) {
    if (error instanceof RejectedVault)
      throw new CredentialError("Vault is not recognised", 403, "forbidden")
    throw error
  }
  if (tenant.source === "legacy" || tenant.owner !== credential.owner)
    throw new CredentialError(
      "This credential no longer matches the vault's owner",
      403,
      "mandate_inactive"
    )
  const legacy = env.GUARDIAN_DEPLOYMENT_JSON
    ? deploymentFromEnvironment(env.GUARDIAN_DEPLOYMENT_JSON, config.chainId)
    : null
  const access = {
    owner: tenant.owner,
    vault: tenant.vault,
    deployment: deploymentForTenant(platform, legacy, tenant),
    client,
    tenant,
    platform,
  }
  const [selected, { mandates }] = await Promise.all([
    selectedAgent(db, config.chainId, tenant.vault),
    mandatesForAccess(db, config, access),
  ])
  const active = activeOf(mandates)
  const mine = active.find((m) => m.agentId === credential.agentId)
  if (
    !mine ||
    getAddress(mine.signer) !== credential.signer ||
    !selected ||
    selected.agentId !== credential.agentId
  )
    throw new CredentialError(
      "This credential's agent is not the vault's active agent. Ask the owner for a new credential.",
      403,
      "mandate_inactive"
    )
  if (active.length > 1)
    throw new CredentialError(
      "More than one mandate is active for this vault. The owner must revoke the extras before Guardian acts.",
      409,
      "mandate_conflict"
    )
  // The credential's own active mandate, as listed at the block read above.
  return { ...access, mandate: mine }
}

// Runs one v1 route: network limit, credential with `scope`, then `work`.
export async function run(
  { request, env, config, now = Date.now() },
  scope,
  work
) {
  const db = env.GUARDIAN_IDENTITY_DB
  try {
    await limitNetwork(db, request, now)
    const credential = await authenticateAgent({
      request,
      db,
      chainId: config.chainId,
      scope,
      now,
    })
    return await work(credential)
  } catch (error) {
    if (error instanceof CredentialError)
      return fail(error.status, error.message, error.code)
    if (error instanceof AgentRequestRejected)
      return fail(
        error.status,
        error.message,
        error.status === 401 ? "signature_invalid" : undefined
      )
    if (error instanceof SignatureRejected)
      return fail(error.status, error.message)
    console.error("Agent API v1 failed:", error?.name || "unknown")
    return fail(
      503,
      "Guardian is unavailable. Retry with the same operationId."
    )
  }
}

export const clientFor = (config, client) => client || createChainClient(config)

// POST /api/v1/agent/payment-requests (scope: payments)
export function paymentRequest(context) {
  return run(context, "payments", async (credential) => {
    const input = await readJson(context.request, 2048)
    if (
      typeof input?.vault !== "string" ||
      input.vault.toLowerCase() !== credential.vault.toLowerCase()
    )
      return fail(403, "This credential is for another vault", "wrong_vault")
    return rewrap(
      await handleAgentPaymentRequest({
        env: context.env,
        config: context.config,
        input,
        credential,
        client: clientFor(context.config, context.client),
      })
    )
  })
}

// POST /api/v1/agent/payment-signatures (scope: payments)
export function paymentSignature(context) {
  return run(context, "payments", async (credential) => {
    const input = await readJson(context.request, 1024)
    const result = await submitAgentSignature({
      env: context.env,
      config: context.config,
      input,
      credential,
      client: clientFor(context.config, context.client),
    })
    return respond(result)
  })
}

// GET /api/v1/agent/pending-signatures (scope: payments). Payments prepared
// for this agent that wait for its signature, most often ones the owner
// prepared in the owner console. Each carries the payment as entered and the
// exact intent to sign, so the agent can check one against the other. Only the
// credential's own vault and agent are listed, and only unexpired intents.
const PENDING_LIMIT = 20
export function pendingSignatures(context) {
  return run(context, "payments", async (credential) => {
    const client = clientFor(context.config, context.client)
    const access = await credentialAccess({
      env: context.env,
      config: context.config,
      credential,
      client,
    })
    const now = BigInt(
      (await client.getBlock({ blockTag: "latest" })).timestamp
    )
    const { results } = await context.env.GUARDIAN_IDENTITY_DB.prepare(
      "SELECT * FROM payment_operations WHERE vault_address=? AND chain_id=? AND agent_id=? AND status='signing-requested' AND signature IS NULL AND intent_json IS NOT NULL AND CAST(json_extract(intent_json, '$.deadline') AS INTEGER) > ? ORDER BY created_at LIMIT ?"
    )
      .bind(
        access.vault.toLowerCase(),
        context.config.chainId,
        credential.agentId,
        Number(now),
        PENDING_LIMIT
      )
      .all()
    // The query keeps only intents whose deadline is after the latest block
    // (chain time, as the vault and the signature route use), so expired rows
    // never fill the limit. Expired rows are closed as expired-unsigned when
    // their status is read.
    const requests = []
    for (const row of results) {
      const deadline = BigInt(JSON.parse(row.intent_json).deadline)
      const payload = JSON.parse(row.payload_json || "{}")
      requests.push({
        ...awaitingAgentSignature(row, context.config.chainId, access.vault),
        payment: {
          payeeId: payload.payeeId,
          proposedRecipient: payload.proposedRecipient,
          amount: payload.amount,
          purpose: payload.purpose,
          ...(payload.invoiceReference
            ? { invoiceReference: payload.invoiceReference }
            : {}),
        },
        expiresAt: new Date(Number(deadline) * 1000).toISOString(),
      })
    }
    return respond({ requests })
  })
}

// GET /api/v1/agent/payments/{operationId} (scope: status)
export function paymentStatus(context, operationId) {
  return run(context, "status", async (credential) => {
    if (!/^[0-9a-f-]{36}$/i.test(operationId || ""))
      return fail(400, "Invalid operation ID")
    const client = clientFor(context.config, context.client)
    const access = await credentialAccess({
      env: context.env,
      config: context.config,
      credential,
      client,
    })
    return rewrap(
      await getCloudflarePayment(
        null,
        {
          db: d1OwnerDatabase(context.env.GUARDIAN_IDENTITY_DB),
          env: context.env,
        },
        context.config,
        { access, operationId, agentId: credential.agentId }
      )
    )
  })
}

// GET /api/v1/agent/receipts/{txHash} (scope: status). The public verifier's
// evidence, limited to the credential's own vault.
export function receipt(context, transactionHash, verify) {
  return run(context, "status", async (credential) => {
    if (!/^0x[0-9a-f]{64}$/i.test(transactionHash || ""))
      return fail(400, "Enter a 32-byte transaction hash")
    await credentialAccess({
      env: context.env,
      config: context.config,
      credential,
      client: clientFor(context.config, context.client),
    })
    const evidence = await verify(transactionHash)
    if (
      evidence.status === "invalid" ||
      (evidence.transaction?.to &&
        getAddress(evidence.transaction.to) !== credential.vault)
    )
      return fail(404, "No payment from this vault has this transaction hash")
    return respond(evidence)
  })
}

// The fields of a proposal job an agent may see. The owner, the raw model
// result and the invoice text are not returned.
const proposalView = (job) => ({
  jobId: job.jobId,
  operationId: job.operationId,
  status: job.status,
  proposal: job.proposal,
  errorCode: job.errorCode,
  createdAt: new Date(Number(job.createdAt)).toISOString(),
  updatedAt: new Date(Number(job.updatedAt)).toISOString(),
})

// POST /api/v1/agent/proposals (scope: proposals). Runs the owner's model job
// for invoice text; the job counts against the owner's daily model budget.
// The proposal only suggests a payment; the agent still requests it.
export function createProposal(context) {
  return run(context, "proposals", async (credential) => {
    const input = await readJson(context.request, 90000)
    const problem = proposalInputProblem(input)
    if (problem) return fail(problem.status, problem.error)
    const access = await credentialAccess({
      env: context.env,
      config: context.config,
      credential,
      client: clientFor(context.config, context.client),
    })
    const db = context.env.GUARDIAN_IDENTITY_DB
    const started = context.now ?? Date.now()
    let job
    try {
      job = await callJobsBinding(
        context.env.GUARDIAN_JOBS,
        context.env.GUARDIAN_JOBS_SERVICE_TOKEN,
        {
          action: "create",
          owner: access.owner,
          chainId: context.config.chainId,
          vault: access.vault,
          operationId: input.operationId.toLowerCase(),
          proposalInput: input.proposalInput,
        }
      )
    } catch (error) {
      const status = error?.statusCode
      if (status === 409 || status === 429 || status === 413)
        return fail(status, error.message)
      throw error
    }
    // A retried request returns the agent's own job. A job with this
    // operation ID that the agent did not create stays hidden.
    const recorded = await db
      .prepare(
        "INSERT INTO agent_proposals (job_id, credential_id, chain_id, vault_address, agent_id, created_at) " +
          "SELECT ?, ?, ?, ?, ?, ? WHERE ? >= ? " +
          "ON CONFLICT(job_id) DO NOTHING"
      )
      .bind(
        job.jobId,
        credential.credentialId,
        context.config.chainId,
        access.vault.toLowerCase(),
        credential.agentId,
        started,
        Number(job.createdAt),
        started - 5_000
      )
      .run()
    const mine = await db
      .prepare(
        "SELECT job_id FROM agent_proposals WHERE job_id = ? AND chain_id = ? AND vault_address = ? AND agent_id = ?"
      )
      .bind(
        job.jobId,
        context.config.chainId,
        access.vault.toLowerCase(),
        credential.agentId
      )
      .first()
    if (!mine && recorded.meta.changes === 0)
      return fail(
        409,
        "This operationId is already used. Choose a new one.",
        "conflict"
      )
    return respond(proposalView(job), 202)
  })
}

// GET /api/v1/agent/proposals/{jobId} (scope: proposals)
export function getProposal(context, jobId) {
  return run(context, "proposals", async (credential) => {
    if (!/^[0-9a-f-]{36}$/i.test(jobId || ""))
      return fail(404, "Proposal not found")
    const access = await credentialAccess({
      env: context.env,
      config: context.config,
      credential,
      client: clientFor(context.config, context.client),
    })
    const mine = await context.env.GUARDIAN_IDENTITY_DB.prepare(
      "SELECT job_id FROM agent_proposals WHERE job_id = ? AND chain_id = ? AND vault_address = ? AND agent_id = ?"
    )
      .bind(
        jobId.toLowerCase(),
        context.config.chainId,
        access.vault.toLowerCase(),
        credential.agentId
      )
      .first()
    if (!mine) return fail(404, "Proposal not found")
    const job = await callJobsBinding(
      context.env.GUARDIAN_JOBS,
      context.env.GUARDIAN_JOBS_SERVICE_TOKEN,
      {
        action: "get",
        owner: access.owner,
        jobId: mine.job_id,
        vault: access.vault,
      }
    )
    if (!job) return fail(404, "Proposal not found")
    return respond(proposalView(job))
  })
}
