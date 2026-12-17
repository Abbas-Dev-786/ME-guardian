import "server-only"
import { loadConfig } from "@/scripts/lib/config.mjs"
import { openOwnerState } from "@/server/owner-state.mjs"
import { mandatesForAccess } from "@/server/payments/cloudflare-owner-route.mjs"
import {
  AccessError,
  accessResponse,
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
} from "@/server/vaults/access.mjs"
import { selectedAgent } from "@/server/vaults/agents.mjs"
import { activeOf } from "@/server/vaults/mandates.mjs"
import {
  CredentialError,
  issueCredential,
  listCredentials,
  revokeCredential,
  rotateCredential,
} from "@/server/agents/credentials.mjs"

// Owner side of agent credentials. Every action needs the owner session, the
// page origin and on-chain ownership of the vault, as the other owner routes do.

const json = (value, status = 200) =>
  Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })

async function ownerAccess(request, write) {
  const config = loadConfig()
  requireOrigin(request, config, { write })
  const state = await openOwnerState()
  const access = await authorizeVaultAccess({
    request,
    state,
    config,
    vault: requestedVault(request),
  })
  if (access.tenant.source === "legacy")
    throw new AccessError(
      403,
      "The original vault uses Guardian's hosted signer and takes no agent credentials"
    )
  return { config, db: state.env.GUARDIAN_IDENTITY_DB, access }
}

function failure(error) {
  if (error instanceof CredentialError)
    return json({ error: error.message, code: error.code }, error.status)
  return accessResponse(error)
}

export async function listForOwner(request) {
  try {
    const { config, db, access } = await ownerAccess(request, false)
    return json({
      vault: access.vault,
      credentials: await listCredentials(db, config.chainId, access.vault),
    })
  } catch (error) {
    return failure(error)
  }
}

// Body: { agentId, scopes, days, label }. Only the vault's selected, active
// mandate can get a credential, since only that agent can act through Guardian.
export async function issueForOwner(request) {
  try {
    const { config, db, access } = await ownerAccess(request, true)
    const body = await request.json().catch(() => null)
    if (!/^[1-9][0-9]{0,77}$/.test(body?.agentId || ""))
      throw new AccessError(400, "A mandate ID is required")
    const [selected, { mandates }] = await Promise.all([
      selectedAgent(db, config.chainId, access.vault),
      mandatesForAccess(db, config, access),
    ])
    const mandate = activeOf(mandates).find((m) => m.agentId === body.agentId)
    if (!mandate || selected?.agentId !== body.agentId)
      throw new AccessError(
        409,
        "Issue credentials only for the vault's active agent"
      )
    const issued = await issueCredential(db, {
      chainId: config.chainId,
      vault: access.vault,
      owner: access.owner,
      agentId: mandate.agentId,
      signer: mandate.signer,
      scopes: body.scopes,
      label: body.label,
      days: Number(body.days ?? 7),
      mandateExpiresAt: Number(mandate.expiresAt) * 1000,
    })
    return json(issued, 201)
  } catch (error) {
    return failure(error)
  }
}

export async function revokeForOwner(request) {
  try {
    const { config, db, access } = await ownerAccess(request, true)
    const body = await request.json().catch(() => null)
    return json({
      credential: await revokeCredential(db, {
        chainId: config.chainId,
        vault: access.vault,
        credentialId: body?.credentialId,
      }),
    })
  } catch (error) {
    return failure(error)
  }
}

export async function rotateForOwner(request) {
  try {
    const { config, db, access } = await ownerAccess(request, true)
    const body = await request.json().catch(() => null)
    return json(
      await rotateCredential(db, {
        chainId: config.chainId,
        vault: access.vault,
        credentialId: body?.credentialId,
      }),
      201
    )
  } catch (error) {
    return failure(error)
  }
}
