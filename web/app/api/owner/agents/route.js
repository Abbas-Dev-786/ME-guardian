import "server-only"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import { mandatesForAccess } from "@/server/payments/cloudflare-owner-route.mjs"
import {
  accessResponse,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
} from "@/server/vaults/access.mjs"
import { activeOf } from "@/server/vaults/mandates.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Every mandate enrolled for the session wallet's vault, with its on-chain
// state. More than one active mandate blocks Guardian's signing and relaying.
export async function GET(request) {
  try {
    const config = loadConfig()
    requireOrigin(request, config, { write: false })
    const state = await openOwnerState()
    const access = await authorizeVaultAccess({
      request,
      state,
      config,
      vault: requestedVault(request),
    })
    const { mandates, block } = await mandatesForAccess(
      state.env.GUARDIAN_IDENTITY_DB,
      config,
      access
    )
    const active = activeOf(mandates)
    // Each agent's recent payment operations in this vault, newest first.
    const { results } = await state.env.GUARDIAN_IDENTITY_DB.prepare(
      "SELECT operation_id, agent_id, status, decision, reason_code, tx_hash, created_at FROM payment_operations " +
        "WHERE owner_address = ? AND chain_id = ? AND vault_address = ? AND agent_id IS NOT NULL ORDER BY created_at DESC LIMIT 200"
    )
      .bind(
        access.owner.toLowerCase(),
        config.chainId,
        access.vault.toLowerCase()
      )
      .all()
    const history = {}
    for (const row of results) {
      const entry = (history[row.agent_id] ||= {
        requests: 0,
        executed: 0,
        denied: 0,
        recent: [],
      })
      entry.requests += 1
      if (row.status === "confirmed-executed") entry.executed += 1
      if (row.status === "confirmed-denied") entry.denied += 1
      if (entry.recent.length < 5)
        entry.recent.push({
          operationId: row.operation_id,
          status: row.status,
          reasonCode: row.reason_code,
          transactionHash: row.tx_hash,
          createdAt: new Date(Number(row.created_at)).toISOString(),
        })
    }
    return Response.json(
      {
        vault: access.vault,
        owner: access.owner,
        mandates: mandates.map((m) => ({
          ...m,
          history: history[m.agentId] || {
            requests: 0,
            executed: 0,
            denied: 0,
            recent: [],
          },
        })),
        activeCount: active.length,
        blocked: active.length > 1,
        warning:
          active.length > 1
            ? "More than one mandate is active. Guardian will not sign or submit payments until you revoke all but one. A direct contract request from any active mandate can still pass while it is active."
            : null,
        source: { blockNumber: block.number.toString(), blockHash: block.hash },
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    return accessResponse(error)
  }
}
