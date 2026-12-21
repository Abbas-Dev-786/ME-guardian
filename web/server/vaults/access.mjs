import { createHash } from "node:crypto"
import { createPublicClient, getAddress, http, isAddress } from "viem"
import { deploymentFromEnvironment } from "../verification/deployment.mjs"
import {
  RejectedVault,
  deploymentForTenant,
  platformFromEnvironment,
  verifyTenantVault,
} from "./platform.mjs"
import { indexFactory, registerLegacyVault } from "./indexer.mjs"

// Vault access for owner routes and Workers. A wallet session proves only that
// a browser controls one wallet. Which vault that wallet may operate comes from
// the tenant_vaults table and is re-checked against the chain on every request.
// The request may name one of its own vaults; it never chooses an owner.

export class AccessError extends Error {
  constructor(status, message) {
    super(message)
    this.name = "AccessError"
    this.status = status
  }
}

const SESSION_COOKIE = /(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/

export function createChainClient(
  config,
  { timeout = 15000, retryCount = 1 } = {}
) {
  return createPublicClient({
    transport: http(config.rpcUrl, {
      fetchOptions: {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
      },
      timeout,
      retryCount,
    }),
  })
}

// The wallet behind the request's session cookie, or null.
export async function sessionWallet(request, db, now = Date.now()) {
  const cookie = request.headers.get("cookie")?.match(SESSION_COOKIE)
  if (!cookie) return null
  const row = await db
    .prepare(
      "SELECT address FROM owner_sessions WHERE token_hash = ? AND expires_at > ?"
    )
    .bind(createHash("sha256").update(cookie[1]).digest("hex"), now)
    .first()
  return row ? getAddress(row.address) : null
}

// The vault a request names, from the `x-guardian-vault` header, a `vault`
// query parameter, or a value the route already parsed from its body.
export function requestedVault(request, fromBody) {
  const value =
    fromBody ??
    request.headers.get("x-guardian-vault") ??
    new URL(request.url).searchParams.get("vault")
  if (value === null || value === undefined || value === "") return null
  if (typeof value !== "string" || !isAddress(value, { strict: false }))
    throw new AccessError(400, "Invalid vault address")
  return getAddress(value)
}

export async function vaultsOf(db, chainId, wallet) {
  const { results } = await db
    .prepare(
      "SELECT vault_address, registry_set, source, created_block FROM tenant_vaults " +
        "WHERE chain_id = ? AND owner_address = ? ORDER BY created_block, vault_address"
    )
    .bind(chainId, wallet.toLowerCase())
    .all()
  return results
}

// Looks for vaults the indexer has not stored yet. A wallet with no vault asks
// the chain for a bounded number of windows, at most once per `minInterval`.
async function discover({ db, client, platform, wallet, now, minInterval }) {
  if (platform.legacy && platform.legacy.owner === wallet) {
    const known = await db
      .prepare(
        "SELECT 1 AS found FROM tenant_vaults WHERE chain_id = ? AND vault_address = ?"
      )
      .bind(platform.chainId, platform.legacy.vault.toLowerCase())
      .first()
    if (!known)
      try {
        await registerLegacyVault({ client, db, platform })
      } catch (error) {
        // A legacy vault that no longer matches its manifest is simply not registered.
        if (!(error instanceof RejectedVault)) throw error
      }
  }
  for (const set of platform.registrySets) {
    const stream = `factory:${set.factory.address.toLowerCase()}`
    const cursor = await db
      .prepare("SELECT updated_at FROM chain_cursors WHERE stream = ?")
      .bind(stream)
      .first()
    if (cursor && now() - Number(cursor.updated_at) < minInterval) continue
    await indexFactory({
      client,
      db,
      platform,
      setId: set.id,
      maxWindows: 3,
      now,
    })
  }
}

// Resolves and verifies the vault a session wallet operates.
//
//   state    { db, env }  owner state; `env.GUARDIAN_IDENTITY_DB` is the D1 binding
//   config   app config (chainId, rpcUrl)
//   vault    optional vault the request names
//
// Returns { owner, vault, deployment, client, tenant, platform }.
export async function authorizeVaultAccess({
  request,
  state,
  config,
  vault: named = null,
  client = createChainClient(config),
  clock = () => Date.now(),
  discoverInterval = 20,
}) {
  const now = () => Math.floor(clock() / 1000)
  const db = state.env.GUARDIAN_IDENTITY_DB
  const owner = await sessionWallet(request, db, clock())
  if (!owner) throw new AccessError(401, "Owner session required")
  const platform = platformFromEnvironment(state.env, config.chainId)
  if ((await client.getChainId()) !== config.chainId)
    throw new AccessError(503, "Configured RPC chain mismatch")
  let owned = await vaultsOf(db, config.chainId, owner)
  const knowsNamed =
    named && owned.some((r) => r.vault_address === named.toLowerCase())
  // New vaults appear from chain events. Look for them when the wallet has none,
  // names one we have not seen, or names none; the scan is rate-limited.
  if (!knowsNamed) {
    await discover({
      db,
      client,
      platform,
      wallet: owner,
      now,
      minInterval: discoverInterval,
    })
    owned = await vaultsOf(db, config.chainId, owner)
  }
  if (owned.length === 0) throw new AccessError(403, "No vault for this wallet")
  let chosen
  if (named) {
    chosen = owned.find((r) => r.vault_address === named.toLowerCase())
    // Do not reveal whether another wallet's vault exists.
    if (!chosen)
      throw new AccessError(403, "Vault not available to this wallet")
  } else if (owned.length === 1) {
    chosen = owned[0]
  } else {
    throw new AccessError(400, "Choose a vault")
  }
  let tenant
  try {
    tenant = await verifyTenantVault(
      client,
      platform,
      getAddress(chosen.vault_address)
    )
  } catch (error) {
    if (error instanceof RejectedVault)
      throw new AccessError(403, "Vault not available to this wallet")
    throw error
  }
  if (tenant.owner !== owner)
    throw new AccessError(403, "Vault not available to this wallet")
  const legacy = state.env.GUARDIAN_DEPLOYMENT_JSON
    ? deploymentFromEnvironment(
        state.env.GUARDIAN_DEPLOYMENT_JSON,
        config.chainId
      )
    : null
  return {
    owner,
    vault: tenant.vault,
    deployment: deploymentForTenant(platform, legacy, tenant),
    client,
    tenant,
    platform,
  }
}

// Origin and host checks shared by owner routes.
export function requireOrigin(request, config, { write }) {
  if (
    request.headers.get("host") !== new URL(config.origin).host ||
    (write && request.headers.get("origin") !== config.origin)
  )
    throw new AccessError(403, "Origin rejected")
}

export function accessResponse(error) {
  const status = error instanceof AccessError ? error.status : 503
  return Response.json(
    { error: error instanceof AccessError ? error.message : "Unavailable" },
    { status, headers: { "Cache-Control": "no-store, private" } }
  )
}

// The vaults a session wallet owns, after a rate-limited look for new ones.
// Each is the stored record; routes re-verify one vault before acting on it.
export async function listWalletVaults({
  request,
  state,
  config,
  client = createChainClient(config),
  now = () => Math.floor(Date.now() / 1000),
  discoverInterval = 20,
}) {
  const db = state.env.GUARDIAN_IDENTITY_DB
  const owner = await sessionWallet(request, db)
  if (!owner) throw new AccessError(401, "Owner session required")
  const platform = platformFromEnvironment(state.env, config.chainId)
  if ((await client.getChainId()) !== config.chainId)
    throw new AccessError(503, "Configured RPC chain mismatch")
  await discover({
    db,
    client,
    platform,
    wallet: owner,
    now,
    minInterval: discoverInterval,
  })
  const vaults = await vaultsOf(db, config.chainId, owner)
  return {
    owner,
    vaults: vaults.map((row) => ({
      vault: getAddress(row.vault_address),
      source: row.source,
      registrySet: row.registry_set,
      createdBlock: Number(row.created_block),
    })),
  }
}
