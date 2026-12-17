import { getAddress, parseAbiItem } from "viem"
import passportAbi from "../../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import { MAX_LOG_WINDOW } from "./indexer.mjs"

// Every mandate enrolled for one vault, from the passport registry's
// `AgentRegistered` events filtered by the indexed vault topic. The app allows
// one active mandate per vault, but the registry does not: anyone who owns the
// vault can enroll more by calling the registry directly. So the app lists them
// all and refuses to sign or submit while more than one is active.
//
// `vault_agents` caches what the logs say (agent ID, signer, block). Revoked and
// expiry state is read from `getMandate` every time, never cached.

const agentRegistered = parseAbiItem(
  "event AgentRegistered(uint256 indexed agentId, address indexed owner, address indexed vault, address signer)"
)

export class MandateConflict extends Error {
  constructor(message, mandates) {
    super(message)
    this.name = "MandateConflict"
    this.mandates = mandates
  }
}

const stream = (passportRegistry, vault) =>
  `passport:${passportRegistry.toLowerCase()}:${vault.toLowerCase()}`

// Scans new AgentRegistered logs for the vault and stores them. The stored
// cursor trails the head by `confirmations`, so the tail is read again.
export async function indexVaultMandates({
  client,
  db,
  chainId,
  passportRegistry,
  vault,
  fromBlock,
  confirmations = 12,
  window = MAX_LOG_WINDOW,
  maxWindows = Infinity,
  now = () => Math.floor(Date.now() / 1000),
}) {
  const key = stream(passportRegistry, vault)
  const row = await db
    .prepare("SELECT next_block FROM chain_cursors WHERE stream = ?")
    .bind(key)
    .first()
  let next = Math.max(row ? Number(row.next_block) : fromBlock, fromBlock)
  const head = Number(await client.getBlockNumber({ cacheTime: 0 }))
  let windows = 0
  while (next <= head && windows < maxWindows) {
    windows += 1
    const to = Math.min(head, next + window - 1)
    const logs = await client.getLogs({
      address: passportRegistry,
      event: agentRegistered,
      args: { vault },
      fromBlock: BigInt(next),
      toBlock: BigInt(to),
    })
    const statements = logs
      .filter(
        (log) =>
          !log.removed && getAddress(log.args.vault) === getAddress(vault)
      )
      .map((log) =>
        db
          .prepare(
            "INSERT INTO vault_agents (chain_id, vault_address, agent_id, signer_address, enrolled_block, selected) " +
              "VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(chain_id, vault_address, agent_id) DO NOTHING"
          )
          .bind(
            chainId,
            vault.toLowerCase(),
            log.args.agentId.toString(),
            getAddress(log.args.signer).toLowerCase(),
            Number(log.blockNumber)
          )
      )
    const stored =
      to >= head ? Math.max(next, head + 1 - confirmations) : to + 1
    statements.push(
      db
        .prepare(
          "INSERT INTO chain_cursors (stream, next_block, updated_at) VALUES (?, ?, ?) " +
            "ON CONFLICT(stream) DO UPDATE SET next_block = excluded.next_block, updated_at = excluded.updated_at"
        )
        .bind(key, stored, now())
    )
    await db.batch(statements)
    next = to + 1
  }
  // False while older blocks are still unscanned (a capped request).
  return { complete: next > head }
}

// Reads the current on-chain state of every stored mandate for the vault.
// A stored row whose mandate no longer belongs to this vault (a reorganized
// enrollment) is removed.
export async function vaultMandates({
  client,
  db,
  chainId,
  passportRegistry,
  vault,
  blockNumber,
  maxMandates = 100,
}) {
  // A vault owner can enroll any number of mandates; read a bounded number,
  // the most recent first.
  const { results } = await db
    .prepare(
      "SELECT agent_id, signer_address, enrolled_block, selected, label FROM vault_agents " +
        "WHERE chain_id = ? AND vault_address = ? ORDER BY CAST(agent_id AS INTEGER) DESC LIMIT ?"
    )
    .bind(chainId, vault.toLowerCase(), maxMandates)
    .all()
  results.reverse()
  const block =
    blockNumber === undefined
      ? await client.getBlock({ blockTag: "latest" })
      : await client.getBlock({ blockNumber })
  const owner = getAddress(
    await client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "owner",
      blockNumber: block.number,
    })
  )
  const mandates = []
  for (const row of results) {
    const mandate = await client.readContract({
      address: passportRegistry,
      abi: passportAbi,
      functionName: "getMandate",
      args: [BigInt(row.agent_id)],
      blockNumber: block.number,
    })
    if (getAddress(mandate.vault) !== getAddress(vault)) {
      await db
        .prepare(
          "DELETE FROM vault_agents WHERE chain_id = ? AND vault_address = ? AND agent_id = ?"
        )
        .bind(chainId, vault.toLowerCase(), row.agent_id)
        .run()
      continue
    }
    const expired = BigInt(block.timestamp) >= BigInt(mandate.expiresAt)
    mandates.push({
      agentId: row.agent_id,
      signer: getAddress(mandate.signer),
      owner: getAddress(mandate.owner),
      expiresAt: mandate.expiresAt.toString(),
      enrolledBlock: Number(row.enrolled_block),
      selected: row.selected === 1,
      label: row.label || null,
      revoked: mandate.revoked,
      expired,
      // A mandate enrolled by a previous owner cannot act for the current one.
      active:
        !mandate.revoked && !expired && getAddress(mandate.owner) === owner,
    })
  }
  return { mandates, block }
}

// Indexes, then reads. `fromBlock` is where the vault's mandates can start:
// its creation block.
export async function currentMandates(options) {
  const { complete } = await indexVaultMandates(options)
  return { ...(await vaultMandates(options)), complete }
}

export const activeOf = (mandates) => mandates.filter((m) => m.active)

// The one-active-agent rule. `agentId` must be the vault's only active
// mandate. Throws MandateConflict, listing every active mandate, otherwise.
export function requireOnlyActive(mandates, agentId) {
  const active = activeOf(mandates)
  if (active.length === 1 && active[0].agentId === String(agentId)) return
  if (active.length > 1)
    throw new MandateConflict(
      `This vault has ${active.length} active agent mandates. Revoke every mandate except the one you use before Guardian signs or submits payments. A direct contract request from any active mandate can still pass until it is revoked.`,
      active
    )
  throw new MandateConflict(
    active.length === 0
      ? "This vault has no active agent mandate."
      : `The vault's active mandate is agent ${active[0].agentId}, not the selected agent.`,
    active
  )
}

// Enrollment is allowed when the vault has no active mandate, or when it
// replaces exactly the one that is active (the registry revokes it in the same
// transaction).
export function requireEnrollmentAllowed(mandates, replacesAgentId) {
  const active = activeOf(mandates)
  if (active.length === 0 && !replacesAgentId) return
  if (
    active.length === 1 &&
    replacesAgentId &&
    active[0].agentId === String(replacesAgentId)
  )
    return
  if (active.length > 1)
    throw new MandateConflict(
      `This vault has ${active.length} active agent mandates. Revoke the extra ones before enrolling.`,
      active
    )
  if (active.length === 1)
    throw new MandateConflict(
      `Agent ${active[0].agentId} is active. Replace it (replacesAgentId=${active[0].agentId}) or revoke it first.`,
      active
    )
  throw new MandateConflict("There is no active mandate to replace.", active)
}
