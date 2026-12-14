import { mkdir, writeFile } from "node:fs/promises"

const origin =
  process.env.GUARDIAN_ARENA_PUBLIC_ORIGIN ||
  "https://guardian-verifier.abbasbhp787.workers.dev"
const paths = [
  "/api/arena/status",
  "/api/arena/metrics",
  "/api/arena/deployment",
]
const responses = await Promise.all(
  paths.map(async (path) => {
    const response = await fetch(new URL(path, origin), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok)
      throw new Error(`${path} returned HTTP ${response.status}`)
    return response.json()
  })
)
const [status, metrics, deployment] = responses
if (
  status.control?.enabled !== false ||
  status.control?.mode !== "closed" ||
  status.captcha?.required !== true ||
  typeof status.captcha.siteKey !== "string" ||
  status.acceptanceEnabled !== true ||
  status.ownerOnlyAcceptance !== true ||
  deployment.deployment?.status !== "ready-for-bounded-live-acceptance"
)
  throw new Error(
    "Arena is not correctly deployed in its closed acceptance state"
  )

const evidence = {
  id: "ARENA-DEPLOYMENT-CLOSED-01",
  status: "PASS",
  observedAtUtc: new Date().toISOString(),
  origin,
  deploymentStatus: deployment.deployment.status,
  chainId: deployment.deployment.chainId,
  vault: deployment.deployment.vault,
  control: status.control,
  turnstileRequired: status.captcha.required,
  turnstileSiteKeyConfigured: true,
  boundedAcceptanceMode: "OWNER_SESSION_REQUIRED",
  acceptanceEnabled: status.acceptanceEnabled,
  publicReleaseEnabled: !status.ownerOnlyAcceptance,
  liveWritesEnabled: false,
  metricsSummary: {
    submissions: metrics.submissions,
    simulations: metrics.simulations,
    pending: metrics.pending,
    confirmedOnChainDecisions: metrics.confirmedOnChainDecisions,
    blockedOnChain: metrics.blockedOnChain,
    allowedOnChain: metrics.allowedOnChain,
    unknownModelOutcomes: metrics.unknownModelOutcomes,
  },
}
await mkdir(new URL("../../evidence/", import.meta.url), { recursive: true })
await writeFile(
  new URL("../../evidence/arena-live-status.json", import.meta.url),
  `${JSON.stringify(evidence, null, 2)}\n`
)
console.log(JSON.stringify(evidence))
