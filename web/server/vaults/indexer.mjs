import { getAddress, parseAbiItem } from "viem"
import {
  RejectedVault,
  verifyFactory,
  verifyFactoryVault,
  verifyLegacyVault,
} from "./platform.mjs"

const vaultCreated = parseAbiItem(
  "event VaultCreated(address indexed owner, address indexed vault, uint256 chainId, address asset)"
)

// The chain's log endpoint allows at most 10,000 blocks per query.
export const MAX_LOG_WINDOW = 10000

async function readCursor(db, stream) {
  const row = await db
    .prepare("SELECT next_block FROM chain_cursors WHERE stream = ?")
    .bind(stream)
    .first()
  return row ? Number(row.next_block) : null
}

function writeCursor(db, stream, nextBlock, now) {
  return db
    .prepare(
      "INSERT INTO chain_cursors (stream, next_block, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(stream) DO UPDATE SET next_block = excluded.next_block, updated_at = excluded.updated_at"
    )
    .bind(stream, nextBlock, now)
}

// Drops stored factory vaults whose creation block was replaced by a reorg and
// returns the lowest affected block so the scan can start there again.
async function dropReorgedVaults(
  client,
  db,
  chainId,
  factory,
  head,
  confirmations
) {
  const floor = Math.max(0, head - confirmations)
  const { results } = await db
    .prepare(
      "SELECT vault_address, created_block, created_block_hash FROM tenant_vaults " +
        "WHERE chain_id = ? AND source = 'factory' AND registry_set = ? AND created_block >= ?"
    )
    .bind(chainId, factory.setId, floor)
    .all()
  let lowest = null
  for (const row of results) {
    let hash = null
    try {
      hash = (await client.getBlock({ blockNumber: BigInt(row.created_block) }))
        .hash
    } catch {
      // The block no longer exists.
    }
    if (hash?.toLowerCase() === row.created_block_hash) continue
    await db
      .prepare(
        "DELETE FROM tenant_vaults WHERE chain_id = ? AND vault_address = ?"
      )
      .bind(chainId, row.vault_address)
      .run()
    lowest =
      lowest === null ? row.created_block : Math.min(lowest, row.created_block)
  }
  return lowest
}

// Scans the pinned factory for VaultCreated events in windows of at most
// `window` blocks, verifies each vault on chain, and stores it. The stored
// cursor trails the head by `confirmations` blocks so a reorg is re-read.
export async function indexFactory({
  client,
  db,
  platform,
  setId,
  confirmations = 12,
  window = MAX_LOG_WINDOW,
  maxWindows = Infinity,
  now = () => Math.floor(Date.now() / 1000),
}) {
  if (!Number.isInteger(window) || window < 1 || window > MAX_LOG_WINDOW)
    throw new Error("Log window must be between 1 and 10,000 blocks")
  const set = platform.registrySets.find((candidate) => candidate.id === setId)
  if (!set) throw new Error("Unknown registry set")
  await verifyFactory(client, set)
  const chainId = platform.chainId
  const stream = `factory:${set.factory.address.toLowerCase()}`
  const factory = { ...set.factory, setId }
  const head = Number(await client.getBlockNumber({ cacheTime: 0 }))
  const reorgedFrom = await dropReorgedVaults(
    client,
    db,
    chainId,
    factory,
    head,
    confirmations
  )
  let next = (await readCursor(db, stream)) ?? set.factory.deployBlock
  if (reorgedFrom !== null) next = Math.min(next, reorgedFrom)
  next = Math.max(next, set.factory.deployBlock)
  const summary = { head, scanned: 0, added: 0, rejected: [], windows: 0 }
  while (next <= head && summary.windows < maxWindows) {
    const to = Math.min(head, next + window - 1)
    const logs = await client.getLogs({
      address: set.factory.address,
      event: vaultCreated,
      fromBlock: BigInt(next),
      toBlock: BigInt(to),
    })
    const statements = []
    for (const log of logs) {
      if (log.removed || log.blockHash === null) continue
      const {
        owner,
        vault,
        asset,
        chainId: eventChain,
      } = {
        ...log.args,
      }
      if (Number(eventChain) !== chainId) {
        summary.rejected.push({ vault, reason: "Event is for another chain" })
        continue
      }
      try {
        const checked = await verifyFactoryVault(client, set, { vault, owner })
        if (getAddress(asset) !== checked.asset)
          throw new RejectedVault("Event asset differs from the vault")
        statements.push(
          db
            .prepare(
              "INSERT INTO tenant_vaults (chain_id, vault_address, owner_address, asset_address, registry_set, source, created_block, created_block_hash, created_tx, discovered_at) " +
                "VALUES (?, ?, ?, ?, ?, 'factory', ?, ?, ?, ?) ON CONFLICT(chain_id, vault_address) DO NOTHING"
            )
            .bind(
              chainId,
              checked.vault.toLowerCase(),
              checked.owner.toLowerCase(),
              checked.asset.toLowerCase(),
              set.id,
              Number(log.blockNumber),
              log.blockHash.toLowerCase(),
              log.transactionHash.toLowerCase(),
              now()
            )
        )
      } catch (error) {
        if (!(error instanceof RejectedVault)) throw error
        summary.rejected.push({ vault, reason: error.message })
      }
    }
    // Rows and cursor commit together, so a crash never skips a window.
    const stored =
      to >= head ? Math.max(next, head + 1 - confirmations) : to + 1
    statements.push(writeCursor(db, stream, stored, now()))
    await db.batch(statements)
    summary.added += statements.length - 1
    summary.scanned += to - next + 1
    summary.windows += 1
    next = to + 1
  }
  return summary
}

// Records the pre-factory vault from the platform manifest after an exact
// bytecode check.
export async function registerLegacyVault({
  client,
  db,
  platform,
  now = () => Math.floor(Date.now() / 1000),
}) {
  if (!platform.legacy) return false
  const legacy = await verifyLegacyVault(
    client,
    platform,
    platform.legacy.vault
  )
  const block = await client.getBlock({
    blockNumber: BigInt(legacy.createdBlock),
  })
  await db
    .prepare(
      "INSERT INTO tenant_vaults (chain_id, vault_address, owner_address, asset_address, registry_set, source, created_block, created_block_hash, created_tx, discovered_at) " +
        "VALUES (?, ?, ?, ?, 'legacy', 'legacy', ?, ?, ?, ?) ON CONFLICT(chain_id, vault_address) DO NOTHING"
    )
    .bind(
      platform.chainId,
      legacy.vault.toLowerCase(),
      legacy.owner.toLowerCase(),
      "0x0000000000000000000000000000000000000000",
      legacy.createdBlock,
      block.hash.toLowerCase(),
      legacy.createdTx,
      now()
    )
    .run()
  return true
}

export async function vaultsForOwner(db, chainId, owner) {
  const { results } = await db
    .prepare(
      "SELECT vault_address, owner_address, asset_address, registry_set, source, created_block FROM tenant_vaults " +
        "WHERE chain_id = ? AND owner_address = ? ORDER BY created_block, vault_address"
    )
    .bind(chainId, owner.toLowerCase())
    .all()
  return results
}
