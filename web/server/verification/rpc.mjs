import { createChainClient } from "../vaults/access.mjs"
import { RejectedVault } from "../vaults/platform.mjs"

const HASH = /^0x[0-9a-f]{64}$/i
const MAX_HEAD_AGE_SECONDS = 300n
const MAX_HEAD_AHEAD_SECONDS = 30n

// A fallback is optional and must identify the same chain at a pinned block.
// The URL remains server-side. Public deployments require HTTPS, while a local
// test can use a loopback HTTP endpoint.
function backupConfig(config, env) {
  const value = env.GUARDIAN_VERIFICATION_BACKUP_RPC_URL
  if (!value) return null
  const rpc = new URL(value)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(rpc.hostname)
  if (
    rpc.protocol !== "https:" &&
    !(config.profile === "local" && rpc.protocol === "http:" && local)
  )
    throw new Error("Backup verification RPC must use HTTPS")
  const block = env.GUARDIAN_VERIFICATION_CHECKPOINT_BLOCK
  const hash = env.GUARDIAN_VERIFICATION_CHECKPOINT_HASH
  if (!/^(?:0|[1-9][0-9]*)$/.test(block || "") || !HASH.test(hash || ""))
    throw new Error("Backup verification checkpoint is invalid")
  return { rpcUrl: rpc.href, block: BigInt(block), hash: hash.toLowerCase() }
}

async function verifyBackup(client, config, checkpoint, now) {
  const [chainId, anchor, head] = await Promise.all([
    client.getChainId(),
    client.getBlock({ blockNumber: checkpoint.block }),
    client.getBlock({ blockTag: "latest" }),
  ])
  const time = BigInt(Math.floor(now() / 1000))
  if (
    chainId !== config.chainId ||
    anchor.hash?.toLowerCase() !== checkpoint.hash ||
    head.number === null ||
    !HASH.test(head.hash || "") ||
    head.number < checkpoint.block ||
    head.timestamp < time - MAX_HEAD_AGE_SECONDS ||
    head.timestamp > time + MAX_HEAD_AHEAD_SECONDS
  )
    throw new Error(
      "Backup verification RPC failed its chain or freshness check"
    )
  return head
}

// Retry the entire read with a single backup client, never individual calls.
// A rejected vault or a definitive result does not become a backup success.
export async function withVerificationRpc({
  config,
  env,
  read,
  unavailable = () => false,
  makeClient = createChainClient,
  primaryOptions,
  now = Date.now,
}) {
  let checkpoint = null
  try {
    checkpoint = backupConfig(config, env)
  } catch {
    // An unusable backup must not affect a healthy primary.
  }
  // When a backup is configured, do not wait through two long primary
  // timeouts before switching. Other callers keep the existing defaults.
  const options = checkpoint ? { timeout: 8000, retryCount: 0 } : primaryOptions
  let primaryResult
  let primaryError
  try {
    primaryResult = await read(makeClient(config, options), { backup: false })
    if (!unavailable(primaryResult)) return primaryResult
  } catch (error) {
    if (error instanceof RejectedVault) throw error
    primaryError = error
  }
  try {
    if (checkpoint) {
      const client = makeClient(
        { ...config, rpcUrl: checkpoint.rpcUrl },
        options
      )
      const head = await verifyBackup(client, config, checkpoint, now)
      return await read(client, { backup: true, head })
    }
  } catch {
    // Preserve the primary failure without exposing RPC credentials or URL.
  }
  if (primaryError) throw primaryError
  return primaryResult
}
