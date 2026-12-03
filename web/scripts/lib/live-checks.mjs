import { deepStrictEqual } from "node:assert"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { liveContext } from "./deploy.mjs"
import { enroll, gateState } from "./enrollment.mjs"
import { custody } from "./custody.mjs"
import { readMandate } from "../../server/verification/mandate.mjs"
import { writeEvidenceArtifact } from "./evidence.mjs"

const definitions = {
  "ID-03": {
    requires: ["ID-02", "ASSET-01"],
    artifact: "attestation.json",
    observed: "Confirmed enrollment and all four on-chain rejection probes.",
  },
  "ASSET-02": {
    requires: ["ASSET-01"],
    artifact: "deposit.json",
    observed:
      "Confirmed native deposit with reconciled owner and vault balances.",
  },
  "ASSET-03": {
    requires: ["ID-03", "ASSET-02"],
    artifact: "payout.json",
    observed:
      "Confirmed signed payout with exact vault debit and payee credit.",
  },
  "ASSET-04": {
    requires: ["ASSET-03"],
    artifact: "recovery.json",
    observed:
      "Confirmed frozen denial, consumed nonce, unauthorized recovery rejection and owner recovery.",
  },
  "ID-04": {
    requires: ["ID-03"],
    artifact: "verifier-snapshot.json",
    observed:
      "Wallet-free HTTPS read and reviewer observation agree with the on-chain mandate.",
  },
}
async function publicSnapshot(ctx, d, state) {
  const origin = new URL(
    process.env.GUARDIAN_VERIFIER_ORIGIN || ctx.config.origin
  )
  if (origin.protocol !== "https:" || origin.username || origin.password)
    throw new Error("Configure a public HTTPS verifier origin")
  const id = BigInt(state.get("agentId"))
  const request = (path) =>
    fetch(new URL(path, origin.origin), {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    })
  const [page, api] = await Promise.all([
    request("/verify"),
    request("/api/verify/mandates/" + id),
  ])
  if (
    !api.ok ||
    !page.ok ||
    !api.headers.get("cache-control")?.includes("no-store")
  )
    throw new Error("Public verifier is unavailable or cacheable")
  const actual = await api.json()
  const { observation } = state.get("issuance")
  const block = BigInt(actual.source.blockNumber)
  const expected = await readMandate(ctx.client, d, id, observation, block)
  const head = await ctx.client.getBlock()
  if (
    !expected.observation ||
    BigInt(expected.source.blockTimestamp) > head.timestamp ||
    head.timestamp - BigInt(expected.source.blockTimestamp) > 120n
  )
    throw new Error("Public evidence is stale or unbound")
  const { observedAt, ...publicSource } = actual.source
  const { observedAt: localTime, ...expectedSource } = expected.source
  if (
    !Number.isFinite(Date.parse(observedAt)) ||
    Math.abs(Date.parse(localTime) - Date.parse(observedAt)) > 120000
  )
    throw new Error("Public read timestamp is stale")
  deepStrictEqual(
    { ...actual, source: publicSource },
    { ...expected, source: expectedSource }
  )
  const html = await page.text()
  for (const field of [
    expected.observation.label,
    observation.checkedAt,
    expected.authorization,
    d.vault,
    expected.enrollment.issuerId,
  ])
    if (!html.includes(field))
      throw new Error("Wallet-free HTML omits an expected field")
  // Record the independent browser observation only after the reviewer supplies it.
  const review = JSON.parse(
    await readFile(".guardian/verifier-review.json", "utf8").catch(() => {
      throw new Error(
        "Public read passed. Wallet-free browser review required in .guardian/verifier-review.json"
      )
    })
  )
  const reviewedAt = Date.parse(review.checkedAt)
  if (
    review.url !== origin.origin + "/verify" ||
    review.walletConnected !== false ||
    review.claimHash !== expected.enrollment.claimHash ||
    review.mandateState !== expected.authorization ||
    !review.reviewer?.trim() ||
    !Number.isFinite(reviewedAt) ||
    reviewedAt < Date.parse(observation.checkedAt) ||
    reviewedAt > Date.now()
  )
    throw new Error("Browser review does not match the current public mandate")
  return {
    url: review.url,
    reviewer: review.reviewer,
    reviewedAt: review.checkedAt,
    mandateState: expected.authorization,
    observation: expected.observation,
    enrollment: expected.enrollment,
    source: actual.source,
    agentId: id,
  }
}
export async function runLiveCheck(id, config, directory) {
  const definition = definitions[id]
  const status = JSON.parse(
    await readFile(join(directory, "status.json"), "utf8")
  )
  for (const prerequisite of definition.requires) {
    const result = status[prerequisite]
    if (
      result?.status !== "PASS" ||
      result.environment !== "live-me" ||
      result.owner?.toLowerCase() !==
        process.env.GUARDIAN_EXPECTED_OWNER?.toLowerCase()
    )
      throw new Error(
        "Requires a live " + prerequisite + " pass for this owner"
      )
  }
  const d = JSON.parse(await readFile("deployments/live-me.json", "utf8"))
  const ctx = await liveContext(config)
  try {
    if (d.chainId !== config.chainId || d.owner !== ctx.owner)
      throw new Error("Deployment and wallet configuration differ")
    const state = gateState(ctx, d.vault)
    const result =
      id === "ID-03"
        ? await enroll(ctx, d, state)
        : id === "ID-04"
          ? await publicSnapshot(ctx, d, state)
          : await custody(id, ctx, d, state)
    const artifact = await writeEvidenceArtifact(
      directory,
      definition.artifact,
      result
    )
    return {
      status: "PASS",
      owner: ctx.owner,
      observed: definition.observed,
      artifactRefs: [artifact],
      proof: {
        chainId: d.chainId,
        vault: d.vault,
        agentId: result.agentId,
        ...(id === "ID-03"
          ? { observation: result.observation, claimHash: result.claimHash }
          : {}),
      },
    }
  } finally {
    ctx.db.close()
  }
}
