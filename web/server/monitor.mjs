import { createPublicClient, getAddress, http } from "viem"
import passportAbi from "../shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { DEFAULT_GLOBAL_DAILY_WEI, dayKey } from "./payments/tenant-gas.mjs"
import { platformFromEnvironment } from "./vaults/platform.mjs"
import { deploymentFromEnvironment } from "./verification/deployment.mjs"

// Health checks for alerting. Each check returns zero or more problems
// { id, severity, message }. Only public data and counts go into messages:
// no keys, tokens, invoice text or identity evidence.

const MINUTE = 60_000
const HOUR = 3_600_000
// Statuses that no longer hold the relayer lane. "held" is waiting for the
// owner, not for the relayer: its transaction is mined, so it is not stuck.
const FINAL = [
  "confirmed-executed",
  "confirmed-denied",
  "held",
  "held-expired-unclosed",
  "held-declined",
  "held-expired",
  "reverted",
  "cancelled",
]

export const thresholds = (env) => ({
  // Ten relays at a per-transaction ceiling (GUARDIAN_RELAYER_MAX_COST_WEI) of
  // 3e9 wei. Set it to ten times that ceiling when the ceiling changes.
  relayerMinWei: BigInt(env.GUARDIAN_ALERT_RELAYER_MIN_WEI || "30000000000"),
  laneBlockedMinutes: Number(env.GUARDIAN_ALERT_LANE_MINUTES || 15),
  failedPerHour: Number(env.GUARDIAN_ALERT_FAILED_PER_HOUR || 5),
  budgetShare: Number(env.GUARDIAN_ALERT_BUDGET_SHARE || 0.8),
  mandateExpiryHours: Number(env.GUARDIAN_ALERT_MANDATE_HOURS || 48),
  globalGasWei: BigInt(
    env.GUARDIAN_RELAYER_GLOBAL_DAILY_WEI || DEFAULT_GLOBAL_DAILY_WEI
  ),
  meLookupsPerDay: Number(env.GUARDIAN_ME_LOOKUPS_PER_DAY || 2000),
})

export async function collectProblems({ env, client, now = Date.now() }) {
  const db = env.GUARDIAN_IDENTITY_DB
  const limits = thresholds(env)
  const problems = []
  const all = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .all()
      .then((r) => r.results)
  const first = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .first()

  // The stop switch is on.
  const control = await first(
    "SELECT payments_paused, reason FROM platform_control WHERE singleton = 1"
  ).catch(() => null)
  if (control?.payments_paused === 1)
    problems.push({
      id: "payments-paused",
      severity: "warning",
      message: `Payments are paused${control.reason ? `: ${control.reason}` : ""}.`,
    })

  // A relayed transaction is unresolved for too long: it holds the shared
  // relayer lane for every tenant.
  const stuck = await all(
    `SELECT operation_id, status, updated_at FROM payment_operations
     WHERE signed_raw_tx IS NOT NULL AND status NOT IN (${FINAL.map(() => "?").join(",")})
       AND updated_at < ? ORDER BY updated_at LIMIT 5`,
    ...FINAL,
    now - limits.laneBlockedMinutes * MINUTE
  )
  if (stuck.length)
    problems.push({
      id: "relayer-lane-blocked",
      severity: "critical",
      message: `${stuck.length} relayed payment(s) unresolved for over ${limits.laneBlockedMinutes} minutes; the oldest is ${stuck[0].operation_id} (${stuck[0].status}). See the stuck-nonce runbook.`,
    })

  // Many payment operations failed in the last hour.
  const failed = await first(
    "SELECT count(*) AS n FROM payment_operations WHERE status = 'failed' AND updated_at >= ?",
    now - HOUR
  )
  if (Number(failed?.n || 0) >= limits.failedPerHour)
    problems.push({
      id: "failed-operations",
      severity: "warning",
      message: `${failed.n} payment operations failed in the last hour.`,
    })

  // Shared daily budgets nearly used up.
  const gas = await first(
    "SELECT COALESCE(SUM(CAST(reserved_wei AS INTEGER) + CAST(spent_wei AS INTEGER)), 0) AS used FROM tenant_gas_ledger WHERE day_key = ?",
    dayKey(now)
  ).catch(() => null)
  const usedGas = BigInt(gas?.used || 0)
  if (Number(usedGas) >= limits.budgetShare * Number(limits.globalGasWei))
    problems.push({
      id: "global-gas-budget",
      severity: "warning",
      message: `The shared relayer gas budget for today is ${((Number(usedGas) / Number(limits.globalGasWei)) * 100).toFixed(0)}% used.`,
    })
  const lookups = await first(
    "SELECT COALESCE(SUM(requests), 0) AS n FROM identity_lookup_budget WHERE wallet_address LIKE 'me-global-day:%' AND window_start = ?",
    Math.floor(now / 86_400_000) * 86_400_000
  ).catch(() => null)
  if (Number(lookups?.n || 0) >= limits.budgetShare * limits.meLookupsPerDay)
    problems.push({
      id: "me-lookup-budget",
      severity: "warning",
      message: `${lookups.n} of ${limits.meLookupsPerDay} ME ID lookups used today.`,
    })

  if (client) {
    // Each relayer that has reserved a nonce: its gas balance.
    const relayers = await all(
      "SELECT relayer_address FROM payment_relayer_state"
    ).catch(() => [])
    for (const { relayer_address: address } of relayers) {
      const balance = await client.getBalance({ address: getAddress(address) })
      if (balance < limits.relayerMinWei)
        problems.push({
          id: `relayer-balance:${address.toLowerCase()}`,
          severity: "critical",
          message: `Relayer ${getAddress(address)} has ${balance} wei, below ${limits.relayerMinWei} wei. Fund it.`,
        })
    }

    // Selected agents: more than one active mandate in a vault, or the
    // selected mandate expiring soon.
    const platform = (() => {
      try {
        return platformFromEnvironment(env, Number(env.EXPECTED_EVM_CHAIN_ID))
      } catch {
        return null
      }
    })()
    const legacy = env.GUARDIAN_DEPLOYMENT_JSON
      ? deploymentFromEnvironment(
          env.GUARDIAN_DEPLOYMENT_JSON,
          Number(env.EXPECTED_EVM_CHAIN_ID)
        )
      : null
    const agents = await all(
      `SELECT a.vault_address, a.agent_id, a.selected, v.registry_set
       FROM vault_agents a LEFT JOIN tenant_vaults v
         ON v.chain_id = a.chain_id AND v.vault_address = a.vault_address
       ORDER BY a.vault_address LIMIT 200`
    ).catch(() => [])
    const registryFor = (row) =>
      row.registry_set === "legacy" || !row.registry_set
        ? legacy?.passportRegistry
        : platform?.registrySets.find((s) => s.id === row.registry_set)
            ?.passportRegistry
    const block = await client.getBlock({ blockTag: "latest" })
    const activeByVault = new Map()
    for (const row of agents) {
      const registry = registryFor(row)
      if (!registry) continue
      const mandate = await client.readContract({
        address: registry,
        abi: passportAbi,
        functionName: "getMandate",
        args: [BigInt(row.agent_id)],
      })
      const active =
        !mandate.revoked && BigInt(block.timestamp) < BigInt(mandate.expiresAt)
      if (active)
        activeByVault.set(
          row.vault_address,
          (activeByVault.get(row.vault_address) || 0) + 1
        )
      const hoursLeft =
        (Number(mandate.expiresAt) - Number(block.timestamp)) / 3600
      if (row.selected === 1 && active && hoursLeft < limits.mandateExpiryHours)
        problems.push({
          id: `mandate-expiring:${row.vault_address}:${row.agent_id}`,
          severity: "warning",
          message: `Agent ${row.agent_id} of vault ${getAddress(row.vault_address)} expires in ${Math.max(0, Math.floor(hoursLeft))} hours. The owner should enroll a replacement.`,
        })
    }
    for (const [vault, count] of activeByVault)
      if (count > 1)
        problems.push({
          id: `multiple-mandates:${vault}`,
          severity: "warning",
          message: `Vault ${getAddress(vault)} has ${count} active mandates; Guardian is not paying from it until all but one are revoked.`,
        })
  }
  return problems
}

// Compares the current problems with the stored state and decides what to
// send: new problems, reminders every `repeatMs`, and resolutions.
export async function updateAlerts({
  db,
  problems,
  now = Date.now(),
  repeatMs = 6 * HOUR,
}) {
  const { results: stored } = await db
    .prepare("SELECT * FROM alert_state WHERE active = 1")
    .all()
  const current = new Map(problems.map((p) => [p.id, p]))
  const outgoing = []
  for (const problem of problems) {
    const previous = stored.find((s) => s.alert_id === problem.id)
    if (!previous || now - previous.last_sent >= repeatMs) {
      outgoing.push({ ...problem, state: previous ? "ongoing" : "new" })
      await db
        .prepare(
          `INSERT INTO alert_state (alert_id, active, severity, detail, first_seen, last_sent) VALUES (?, 1, ?, ?, ?, ?)
           ON CONFLICT(alert_id) DO UPDATE SET active = 1, severity = excluded.severity, detail = excluded.detail, last_sent = excluded.last_sent,
             first_seen = CASE WHEN alert_state.active = 1 THEN alert_state.first_seen ELSE excluded.first_seen END`
        )
        .bind(problem.id, problem.severity, problem.message, now, now)
        .run()
    }
  }
  for (const previous of stored)
    if (!current.has(previous.alert_id)) {
      outgoing.push({
        id: previous.alert_id,
        severity: "resolved",
        state: "resolved",
        message: `Resolved: ${previous.detail}`,
      })
      await db
        .prepare(
          "UPDATE alert_state SET active = 0, last_sent = ? WHERE alert_id = ?"
        )
        .bind(now, previous.alert_id)
        .run()
    }
  return outgoing
}

// Every alert is logged; with GUARDIAN_ALERT_WEBHOOK_URL (a Worker secret) it
// is also posted. The body carries both `text` (Slack) and `content` (Discord).
export async function deliverAlerts(env, alerts, { fetcher = fetch } = {}) {
  if (!alerts.length) return { logged: 0, posted: 0 }
  const label = env.GUARDIAN_ALERT_LABEL || "Guardian"
  const text = alerts
    .map((a) => `[${label}] ${a.severity.toUpperCase()} ${a.message}`)
    .join("\n")
  for (const alert of alerts)
    console.error("GUARDIAN ALERT", JSON.stringify(alert))
  const url = env.GUARDIAN_ALERT_WEBHOOK_URL
  if (!url) return { logged: alerts.length, posted: 0 }
  if (!/^https:\/\//.test(url)) throw new Error("Alert webhook must use https")
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, content: text.slice(0, 1900) }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`Alert webhook returned ${response.status}`)
  return { logged: alerts.length, posted: alerts.length }
}

export async function runMonitor(env, { now = Date.now(), fetcher } = {}) {
  const client = env.EVM_RPC_URL
    ? createPublicClient({
        transport: http(env.EVM_RPC_URL, {
          fetchOptions: {
            headers: {
              accept: "application/json",
              "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
            },
          },
          timeout: 15000,
          retryCount: 1,
        }),
      })
    : null
  let problems
  try {
    problems = await collectProblems({ env, client, now })
  } catch (error) {
    // The monitor itself failing is an alert too.
    problems = [
      {
        id: "monitor-failed",
        severity: "critical",
        message: `Health checks could not run (${error?.name || "error"}).`,
      },
    ]
  }
  const alerts = await updateAlerts({
    db: env.GUARDIAN_IDENTITY_DB,
    problems,
    now,
  })
  return {
    problems,
    alerts,
    delivery: await deliverAlerts(env, alerts, { fetcher }),
  }
}
