import { getAddress, parseAbiItem } from "viem"
import identityAbi from "../../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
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
// expiry state is read from `getMandate` on every check, with one exception: a
// mandate that can never be active again is cached as final. In the registry,
// revocation is permanent and `expiresAt` is fixed at enrollment, so a mandate
// read as revoked or expired at a block at least `confirmations` deep (where a
// reorganization is not expected to reach) stays that way. Final rows are
// shown from the cache and are left out of the bounded chain read. A mandate
// whose owner differs from the vault owner is never final: the vault can be
// transferred back.
//
// Each listed mandate has two kinds of state. `active` (not revoked, not
// expired, enrolled by the current vault owner) is what the one-active rules
// count. It ignores the vault freeze and the identity epoch quarantine, since
// both can be lifted and the mandate would then pay again. `authorization`
// and `canPayNow` say whether it can pay at the block read, matching
// readMandate in verification/mandate.mjs.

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

// Whether a mandate can authorize a payment, with the same precedence as
// readMandate in verification/mandate.mjs: Revoked > Frozen > Quarantined >
// Expired > Active. "OwnerChanged" takes the place of Active for a mandate
// enrolled by a previous vault owner (readMandate refuses such a mandate).
// `quarantined` is null when it was not read (final rows).
export function mandateAuthorization({
  revoked,
  frozen,
  quarantined,
  expired,
  ownerMatches,
}) {
  if (revoked) return "Revoked"
  if (frozen) return "Frozen"
  if (quarantined) return "Quarantined"
  if (expired) return "Expired"
  if (!ownerMatches) return "OwnerChanged"
  return "Active"
}

// A final row as listed, from the cache alone. For an expired row, `revoked`
// is the state when it became final (a later revocation is not read), and the
// identity quarantine is not read (`quarantined: null`).
function finalMandate(row, block, frozen) {
  const revoked = row.final_state === "revoked"
  const expired =
    row.final_state === "expired" ||
    BigInt(block.timestamp) >= BigInt(row.mandate_expires_at)
  return {
    agentId: row.agent_id,
    signer: getAddress(row.signer_address),
    owner: getAddress(row.mandate_owner),
    expiresAt: row.mandate_expires_at,
    enrolledBlock: Number(row.enrolled_block),
    selected: row.selected === 1,
    label: row.label || null,
    revoked,
    expired,
    active: false,
    quarantined: null,
    authorization: mandateAuthorization({
      revoked,
      frozen,
      quarantined: false,
      expired,
      ownerMatches: true,
    }),
    canPayNow: false,
  }
}

// Marks rows final that `vaultMandates` read as revoked or expired at `block`.
// The state is read again at the confirmed block (`confirmations - 1` below
// `block`; `block` itself when confirmations is 1) and stored only if it
// holds there and the mandate still belongs to this vault. A row seen
// terminal only above the confirmed block stays open and is read next time.
async function finalizeMandates({
  client,
  db,
  chainId,
  passportRegistry,
  vault,
  block,
  confirmations,
  candidates,
}) {
  if (candidates.length === 0) return
  const number = block.number - BigInt(Math.max(1, confirmations)) + 1n
  if (number < 0n) return
  const confirmed =
    number === block.number
      ? block
      : await client.getBlock({ blockNumber: number })
  const statements = []
  for (const { row, mandate } of candidates) {
    // Not enrolled yet at the confirmed block.
    if (BigInt(row.enrolled_block) > number) continue
    const settled =
      number === block.number
        ? mandate
        : await client.readContract({
            address: passportRegistry,
            abi: passportAbi,
            functionName: "getMandate",
            args: [BigInt(row.agent_id)],
            blockNumber: number,
          })
    if (getAddress(settled.vault) !== getAddress(vault)) continue
    const state = settled.revoked
      ? "revoked"
      : BigInt(confirmed.timestamp) >= BigInt(settled.expiresAt)
        ? "expired"
        : null
    if (!state) continue
    statements.push(
      db
        .prepare(
          "UPDATE vault_agents SET final_state = ?, final_block = ?, signer_address = ?, mandate_owner = ?, mandate_expires_at = ? " +
            "WHERE chain_id = ? AND vault_address = ? AND agent_id = ? AND final_state IS NULL"
        )
        .bind(
          state,
          Number(number),
          getAddress(settled.signer).toLowerCase(),
          getAddress(settled.owner).toLowerCase(),
          settled.expiresAt.toString(),
          chainId,
          vault.toLowerCase(),
          row.agent_id
        )
    )
  }
  if (statements.length > 0) await db.batch(statements)
}

// Reads the current on-chain state of every open (not final) stored mandate
// for the vault, and lists final ones from the cache. A stored row whose
// mandate no longer belongs to this vault (a reorganized enrollment) is
// removed. Open rows seen revoked or expired at a confirmed block are marked
// final for later reads. Returns the vault's `frozen` state too; the owner,
// freeze, mandates and quarantines are all read at `block`.
export async function vaultMandates({
  client,
  db,
  chainId,
  passportRegistry,
  vault,
  blockNumber,
  confirmations = 12,
  maxMandates = 100,
}) {
  // A vault owner can enroll any number of mandates; read a bounded number of
  // open ones, the most recent first. One extra row shows whether older open
  // ones were left out (`truncated`): a mandate left out may be active, so
  // callers must not treat the list as every mandate. Final rows cannot be
  // active, so they do not count toward the bound or `truncated`.
  const { results: open } = await db
    .prepare(
      "SELECT agent_id, signer_address, enrolled_block, selected, label FROM vault_agents " +
        "WHERE chain_id = ? AND vault_address = ? AND final_state IS NULL ORDER BY CAST(agent_id AS INTEGER) DESC LIMIT ?"
    )
    .bind(chainId, vault.toLowerCase(), maxMandates + 1)
    .all()
  const truncated = open.length > maxMandates
  if (truncated) open.length = maxMandates
  // The most recent final rows, also bounded. Leaving older ones out does not
  // make the list incomplete for the one-active rules.
  const { results: finals } = await db
    .prepare(
      "SELECT agent_id, signer_address, enrolled_block, selected, label, final_state, mandate_owner, mandate_expires_at FROM vault_agents " +
        "WHERE chain_id = ? AND vault_address = ? AND final_state IS NOT NULL ORDER BY CAST(agent_id AS INTEGER) DESC LIMIT ?"
    )
    .bind(chainId, vault.toLowerCase(), maxMandates)
    .all()
  const block =
    blockNumber === undefined
      ? await client.getBlock({ blockTag: "latest" })
      : await client.getBlock({ blockNumber })
  const read = (address, abi, functionName, args = []) =>
    client.readContract({
      address,
      abi,
      functionName,
      args,
      blockNumber: block.number,
    })
  const [vaultOwner, frozen] = await Promise.all([
    read(vault, vaultAbi, "owner"),
    read(vault, vaultAbi, "frozen"),
  ])
  const owner = getAddress(vaultOwner)
  // Quarantine is per issuer epoch: read each one once, and the identity
  // registry address only when an open mandate needs it.
  let identityRegistry = null
  const epochs = new Map()
  const isQuarantined = async (mandate) => {
    identityRegistry ??= read(passportRegistry, passportAbi, "identityRegistry")
    const key = `${mandate.issuerId}:${mandate.epoch}`
    if (!epochs.has(key))
      epochs.set(
        key,
        identityRegistry.then((address) =>
          read(getAddress(address), identityAbi, "isEpochQuarantined", [
            mandate.issuerId,
            mandate.epoch,
          ])
        )
      )
    return (await epochs.get(key)) === true
  }
  const mandates = finals.map((row) => finalMandate(row, block, frozen))
  const candidates = []
  for (const row of open) {
    const mandate = await read(passportRegistry, passportAbi, "getMandate", [
      BigInt(row.agent_id),
    ])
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
    const ownerMatches = getAddress(mandate.owner) === owner
    const quarantined = await isQuarantined(mandate)
    // `active` ignores the vault freeze and the identity quarantine: both can
    // be lifted, and the one-active rules must still count such a mandate.
    // `authorization` and `canPayNow` say whether it can pay at `block`.
    const active = !mandate.revoked && !expired && ownerMatches
    const authorization = mandateAuthorization({
      revoked: mandate.revoked,
      frozen,
      quarantined,
      expired,
      ownerMatches,
    })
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
      active,
      quarantined,
      authorization,
      canPayNow: authorization === "Active",
    })
    if (mandate.revoked || expired) candidates.push({ row, mandate })
  }
  await finalizeMandates({
    client,
    db,
    chainId,
    passportRegistry,
    vault,
    block,
    confirmations,
    candidates,
  })
  mandates.sort((a, b) =>
    BigInt(a.agentId) < BigInt(b.agentId)
      ? -1
      : BigInt(a.agentId) > BigInt(b.agentId)
        ? 1
        : 0
  )
  return { mandates, block, truncated, frozen }
}

// Whether a mandate list from currentMandates holds every mandate. Kept on the
// array as well, so a caller that passes only `mandates` is still checked.
const listState = Symbol("mandateListState")

// Indexes, then reads. `fromBlock` is where the vault's mandates can start:
// its creation block. `complete` is false while older blocks are unscanned or
// while open (not final) stored mandates exceed `maxMandates` (`truncated`).
export async function currentMandates(options) {
  const { complete: scanned } = await indexVaultMandates(options)
  const read = await vaultMandates(options)
  const complete = scanned && !read.truncated
  Object.defineProperty(read.mandates, listState, {
    value: { complete, truncated: read.truncated },
  })
  return { ...read, complete }
}

export const activeOf = (mandates) => mandates.filter((m) => m.active)

// Why a mandate list may leave out an active mandate, or null when it holds
// every mandate that can be active. Takes the result of currentMandates or its
// `mandates` array; any other array has no completeness information.
export function mandateListGap(list) {
  const state = Array.isArray(list) ? list[listState] : list
  if (state?.truncated === true)
    return {
      reason: "truncated",
      message:
        "This vault has more agent mandates enrolled than Guardian can check, so it cannot confirm that only one is active. Guardian will not sign or submit payments for this vault. Revoke every mandate you do not use: a direct contract request from any active mandate can still pass until it is revoked.",
    }
  if (state?.complete !== true)
    return {
      reason: "incomplete",
      message:
        "Guardian has not finished reading this vault's agent enrollments, so it cannot confirm that only one mandate is active. Try again shortly.",
    }
  return null
}

// The one-active rules below take the result of currentMandates
// (`{ mandates, complete, truncated }`) or its `mandates` array. They refuse
// unless the list is known to hold every mandate of the vault: an active
// mandate left out of the list would otherwise pass unseen. A plain array that
// did not come from currentMandates is refused too.
function completeMandates(list) {
  const mandates = Array.isArray(list) ? list : list?.mandates
  if (!Array.isArray(mandates))
    throw new TypeError("Expected the result of currentMandates")
  const gap = mandateListGap(list)
  if (gap) throw new MandateConflict(gap.message, activeOf(mandates))
  return mandates
}

// The one-active-agent rule. `agentId` must be the vault's only active
// mandate. Throws MandateConflict, listing every active mandate, otherwise.
export function requireOnlyActive(list, agentId) {
  const mandates = completeMandates(list)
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
export function requireEnrollmentAllowed(list, replacesAgentId) {
  const mandates = completeMandates(list)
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
