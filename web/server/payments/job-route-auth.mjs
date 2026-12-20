import "server-only"
import { getAddress } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import {
  AccessError,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
} from "@/server/vaults/access.mjs"
import { callJobsBinding } from "@/server/payments/jobs-binding.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"

const paymentStatuses = new Set([
  "queued",
  "processing",
  "signing-requested",
  "signed",
  "relaying",
  "submission-unknown",
  "submitted",
  "confirming",
  "confirmed-executed",
  "confirmed-denied",
  "held",
  "held-expired-unclosed",
  "held-declined",
  "held-expired",
  "expired-unsigned",
  "expired-signed",
  "reverted",
  "replaced",
  "dropped",
  "orphaned",
  "ambiguous",
  "unavailable",
  "failed",
  "cancelling",
  "cancelled",
])

async function openSessionStore() {
  const state = await openOwnerState()
  return { db: state.db, env: state.env }
}

// A payment operation, only if it belongs to this owner and vault. Rows from
// before vaults were recorded belong to the legacy vault.
export async function paymentOperationForOwner(
  operationId,
  owner,
  scope = null
) {
  const { db } = await openSessionStore()
  try {
    const row = await db
      .prepare(
        "SELECT status,chain_id,vault_address FROM payment_operations WHERE operation_id=? AND owner_address=?"
      )
      .get(operationId, getAddress(owner).toLowerCase())
    if (!row || !scope) return row
    const inScope = row.vault_address
      ? row.vault_address.toLowerCase() === scope.vault.toLowerCase() &&
        Number(row.chain_id) === scope.chainId
      : scope.legacy
    return inScope ? row : null
  } finally {
    db.close()
  }
}
export function mergePaymentOperationStatus(job, operation) {
  if (!job || !operation) return job
  return {
    ...job,
    status: paymentStatuses.has(operation.status)
      ? operation.status
      : "submitted",
  }
}

// Session, origin and vault access for the payment-job routes. The vault comes
// from the `x-guardian-vault` header or a `vault` query parameter, and must be
// one of the session wallet's own vaults, verified on chain.
export async function authorizeJobRequest(request, { write = false } = {}) {
  const config = loadConfig()
  try {
    requireOrigin(request, config, { write })
    const state = await openOwnerState()
    const access = await authorizeVaultAccess({
      request,
      state,
      config,
      vault: requestedVault(request),
    })
    return {
      config,
      owner: access.owner,
      deployment: access.deployment,
      vault: access.vault,
      scope: {
        chainId: config.chainId,
        vault: access.vault,
        legacy: access.tenant.source === "legacy",
      },
    }
  } catch (error) {
    if (error instanceof AccessError)
      throw Object.assign(new Error(error.message), { status: error.status })
    throw error
  }
}
export async function callJobsWorker(payload) {
  return callHostedJobsWorker(payload)
}

async function callHostedJobsWorker(payload) {
  const { env } = await openOwnerState()
  return callJobsBinding(
    env.GUARDIAN_JOBS,
    env.GUARDIAN_JOBS_SERVICE_TOKEN,
    payload
  )
}

export function jobError(error) {
  const status =
    error?.status ||
    error?.statusCode ||
    (error?.code === "IDEMPOTENCY_CONFLICT" ? 409 : 503)
  // Only deliberate HTTP errors carry a client-facing message; unexpected
  // internal errors return a generic message.
  const expected = Boolean(
    error?.status || error?.statusCode || error?.code === "IDEMPOTENCY_CONFLICT"
  )
  return Response.json(
    {
      error:
        expected && error?.message
          ? error.message
          : "Payment jobs unavailable.",
    },
    {
      status,
      headers: { "Cache-Control": "no-store, private" },
    }
  )
}
