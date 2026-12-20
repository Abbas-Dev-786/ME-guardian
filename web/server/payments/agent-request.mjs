import { getAddress, isAddress, recoverMessageAddress } from "viem"
import {
  agentRequestMessage,
  invoiceReferenceProblem,
} from "../../shared/agent-request.mjs"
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
  mandatesForAccess,
  postCloudflarePayment,
} from "./cloudflare-owner-route.mjs"

// An external agent asks Guardian to prepare a payment from its vault. The
// agent proves its key by signing the request; Guardian accepts it only from
// the vault's selected agent while that is the vault's only active mandate,
// then runs the same preparation as the owner route (policy, payee, daily
// cap, gas budget). The response is the exact intent for the agent to sign
// and return to /api/agent/payment-signatures.

export class AgentRequestRejected extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = "AgentRequestRejected"
    this.status = status
  }
}

const MAX_SKEW_SECONDS = 300

export async function handleAgentPaymentRequest({
  env,
  config,
  input,
  credential = null,
  client = createChainClient(config),
  now = () => Math.floor(Date.now() / 1000),
}) {
  if (
    !input ||
    typeof input !== "object" ||
    !isAddress(input.vault || "", { strict: false }) ||
    !Number.isSafeInteger(input.issuedAt) ||
    typeof input.signature !== "string" ||
    !/^0x[0-9a-f]{130}$/i.test(input.signature)
  )
    throw new AgentRequestRejected("Invalid agent payment request")
  if (input.invoiceReference !== undefined) {
    const problem = invoiceReferenceProblem(input.invoiceReference)
    if (problem) throw new AgentRequestRejected(problem)
  }
  if (Math.abs(now() - input.issuedAt) > MAX_SKEW_SECONDS)
    throw new AgentRequestRejected(
      "issuedAt must be within 5 minutes of the current time"
    )
  const proposal = {
    operationId: input.operationId,
    payeeId: input.payeeId,
    proposedRecipient: input.proposedRecipient,
    amount: input.amount,
    purpose: input.purpose,
    ...(input.invoiceReference === undefined
      ? {}
      : { invoiceReference: input.invoiceReference }),
  }
  let message
  try {
    message = agentRequestMessage({
      ...proposal,
      chainId: config.chainId,
      vault: input.vault,
      issuedAt: input.issuedAt,
    })
  } catch {
    throw new AgentRequestRejected("Invalid agent payment request")
  }
  const signer = await verifySigner(message, input.signature)
  // With an agent credential (API v1) the request must come from the
  // credential's own vault and key.
  if (
    credential &&
    (getAddress(input.vault) !== credential.vault ||
      signer !== credential.signer)
  )
    throw new AgentRequestRejected(
      "The request does not match this credential's vault and agent key",
      403
    )

  // Refuse a key that is not the vault's selected agent using stored records
  // only, before any chain read. The chain is checked afterwards.
  const db = env.GUARDIAN_IDENTITY_DB
  const stored = await selectedAgent(
    db,
    config.chainId,
    getAddress(input.vault)
  )
  if (!stored || stored.signer !== signer)
    throw new AgentRequestRejected(
      "This key is not the vault's selected active agent",
      403
    )
  // A new agent payment must name its invoice, so Guardian can refuse a second
  // operationId for the same invoice. Without a reference it only continues an
  // operation that already exists in this vault, such as one the owner
  // prepared without a reference whose relay the agent retries.
  if (input.invoiceReference === undefined) {
    const existing =
      typeof input.operationId === "string"
        ? await db
            .prepare(
              "SELECT 1 AS found FROM payment_operations WHERE operation_id=? AND chain_id=? AND vault_address=?"
            )
            .bind(
              input.operationId.toLowerCase(),
              config.chainId,
              getAddress(input.vault).toLowerCase()
            )
            .first()
        : null
    if (!existing)
      throw new AgentRequestRejected(
        "invoiceReference is required: the supplier's invoice number or another ID unique to this invoice"
      )
  }

  if ((await client.getChainId()) !== config.chainId)
    throw new Error("Configured RPC chain mismatch")
  const platform = platformFromEnvironment(env, config.chainId)
  let tenant
  try {
    tenant = await verifyTenantVault(client, platform, getAddress(input.vault))
  } catch (error) {
    if (error instanceof RejectedVault)
      throw new AgentRequestRejected("Vault is not recognised", 404)
    throw error
  }
  // The legacy vault has the hosted signer; external agents use factory vaults.
  if (tenant.source === "legacy")
    throw new AgentRequestRejected(
      "This vault does not take agent requests",
      403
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
  const selected = await selectedAgent(db, config.chainId, tenant.vault)
  const { mandates } = await mandatesForAccess(db, config, access)
  const active = activeOf(mandates)
  // Do not reveal which agents a vault has to a key that is not one of them.
  const mine = active.find((m) => m.signer === signer)
  if (
    !mine ||
    !selected ||
    selected.agentId !== mine.agentId ||
    (credential && credential.agentId !== mine.agentId)
  )
    throw new AgentRequestRejected(
      "This key is not the vault's selected active agent",
      403
    )
  return postCloudflarePayment(null, { db: d1OwnerDatabase(db), env }, config, {
    access,
    proposal,
  })
}

async function verifySigner(message, signature) {
  try {
    return getAddress(await recoverMessageAddress({ message, signature }))
  } catch {
    throw new AgentRequestRejected("Invalid agent signature", 401)
  }
}
