import "server-only"
import { zeroAddress } from "viem"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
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

// Which setup steps the selected vault has completed, read from chain state
// and the owner's own records. Nothing here changes state.
export async function GET(request) {
  try {
    const config = loadConfig()
    requireOrigin(request, config, { write: false })
    const state = await openOwnerState()
    const db = state.env.GUARDIAN_IDENTITY_DB
    const access = await authorizeVaultAccess({
      request,
      state,
      config,
      vault: requestedVault(request),
    })
    const { client, vault, owner } = access
    const read = (functionName, args = []) =>
      client.readContract({ address: vault, abi: vaultAbi, functionName, args })
    const [perTxCap, dailyCap, frozen, asset] = await Promise.all([
      read("perTxCap"),
      read("dailyCap"),
      read("frozen"),
      read("supportedAsset"),
    ])
    const balance =
      asset.toLowerCase() === zeroAddress
        ? await client.getBalance({ address: vault })
        : 0n
    const identity = await db
      .prepare(
        "SELECT checked_at FROM identity_observations WHERE lower(address) = lower(?) ORDER BY checked_at DESC LIMIT 1"
      )
      .bind(owner)
      .first()
    const { results: proofs } = await db
      .prepare(
        "SELECT payee_id FROM vendor_proof_challenges WHERE vault_address = ? AND chain_id = ? AND status = 'verified' ORDER BY created_at DESC LIMIT 5"
      )
      .bind(vault.toLowerCase(), config.chainId)
      .all()
    let supplier = false
    for (const proof of proofs) {
      const payee = await read("approvedPayees", [proof.payee_id])
      if (payee[2]) {
        supplier = true
        break
      }
    }
    const { mandates } = await mandatesForAccess(db, config, access)
    const active = activeOf(mandates)
    const paid = await db
      .prepare(
        "SELECT 1 AS found FROM payment_operations WHERE owner_address = ? AND chain_id = ? AND vault_address = ? AND status = 'confirmed-executed' LIMIT 1"
      )
      .bind(owner.toLowerCase(), config.chainId, vault.toLowerCase())
      .first()
    const steps = [
      { id: "wallet", label: "Connect your wallet", done: true },
      {
        id: "identity",
        label: "Check your ME ID",
        done: Boolean(identity),
        detail: identity ? `Last checked ${identity.checked_at}` : null,
      },
      { id: "vault", label: "Create your vault", done: true, detail: vault },
      {
        id: "limits",
        label: "Set per-payment and daily limits",
        done: perTxCap > 0n && dailyCap > 0n,
        section: "vault",
      },
      {
        id: "supplier",
        label: "Approve a supplier",
        done: supplier,
        section: "suppliers",
      },
      {
        id: "agent",
        label: "Enroll your agent",
        done: active.length === 1 && active[0].selected,
        detail:
          active.length > 1
            ? `${active.length} mandates are active; revoke all but one`
            : null,
        section: "agent",
      },
      {
        id: "funds",
        label: "Fund the vault with test MEC",
        done: balance > 0n,
        detail: `Balance ${balance.toString()} wei`,
        section: "vault",
      },
      {
        id: "payment",
        label: "Make a first payment",
        done: Boolean(paid),
        section: "payments",
      },
    ]
    return Response.json(
      {
        vault,
        frozen,
        steps,
        next: steps.find((step) => !step.done)?.id || null,
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    return accessResponse(error)
  }
}
