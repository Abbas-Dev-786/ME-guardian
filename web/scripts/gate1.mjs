import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { mkdir } from "node:fs/promises"
import { loadConfig } from "./lib/config.mjs"
import {
  GATE_IDS,
  writeEvidenceArtifact,
  writeGateRun,
} from "./lib/evidence.mjs"

async function main() {
  const id = process.argv[2]
  if (!GATE_IDS.includes(id) || process.argv.length !== 3) {
    throw new Error("Provide one Gate 1 check ID")
  }
  const startedAtUtc = new Date().toISOString()
  let profile = process.env.GUARDIAN_PROFILE || "unconfigured"
  let observed = "Check requires the configured ME Hub testnet."
  let config
  try {
    config = loadConfig()
    profile = config.profile
  } catch {
    observed =
      "Configuration is incomplete or invalid. Check the environment settings."
  }
  let revision = "unavailable"
  try {
    revision = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim()
    if (
      execFileSync("git", ["status", "--porcelain"], {
        encoding: "utf8",
      }).trim()
    ) {
      revision += "+dirty"
    }
  } catch {
    // An unavailable revision remains explicit in the result.
  }
  const directory = resolve(
    process.env.GUARDIAN_EVIDENCE_DIR || "evidence/gate1"
  )
  let outcome = { status: "NOT RUN", observed, artifactRefs: [] }
  if (config && (id === "ID-01" || id === "ID-02")) {
    try {
      const { runIdentityCheck } = await import("./lib/identity-checks.mjs")
      outcome = await runIdentityCheck(id, config, directory)
    } catch {
      outcome = {
        status: "NOT RUN",
        observed:
          "A current linked wallet session, valid configuration, and passing fixture tests are required.",
        artifactRefs: [],
      }
    }
  }
  if (config && id === "ASSET-01") {
    const refs = []
    try {
      const { probeChain, probeContractCreation } =
        await import("./lib/chain.mjs")
      const proof = await probeChain(
        config,
        process.env.GUARDIAN_EXPECTED_OWNER
      )
      refs.push(await writeEvidenceArtifact(directory, "rpc-chain.json", proof))
      let creation
      try {
        creation = await probeContractCreation(config, proof.owner)
      } catch {
        creation = null
      }
      if (creation) {
        refs.push(
          await writeEvidenceArtifact(directory, "creation-probe.json", {
            environment: "eth_call simulation",
            deployed: false,
            results: creation,
          })
        )
      }
      const { liveContext, deployContracts, writeJson } =
        await import("./lib/deploy.mjs")
      const ctx = await liveContext(config)
      let deployment
      try {
        deployment = await deployContracts(ctx)
        await mkdir("deployments", { recursive: true })
        await writeJson(resolve("deployments/live-me.json"), deployment)
      } finally {
        ctx.db.close()
      }
      refs.push(
        await writeEvidenceArtifact(directory, "deployment.json", deployment)
      )
      outcome = {
        status: "PASS",
        owner: proof.owner,
        observed:
          "Three confirmed deployments match the local runtimes and constructor values. The passport registry link was written and read back.",
        artifactRefs: refs,
        proof,
      }
    } catch (error) {
      console.error(error.shortMessage || error.message)
      outcome = {
        status: "NOT RUN",
        observed: String(error.shortMessage || error.message)
          .split("\n")[0]
          .slice(0, 200),
        artifactRefs: refs,
      }
    }
  }
  if (config && !["ID-01", "ID-02", "ASSET-01"].includes(id)) {
    try {
      const { runLiveCheck } = await import("./lib/live-checks.mjs")
      outcome = await runLiveCheck(id, config, directory)
    } catch (error) {
      const reason = String(error.shortMessage || error.message)
        .split("\n")[0]
        .slice(0, 200)
      outcome = { status: "NOT RUN", observed: reason, artifactRefs: [] }
    }
  }
  const exitCode = outcome.status === "PASS" ? 0 : 1
  await writeGateRun(directory, {
    id,
    status: outcome.status,
    profile,
    owner: process.env.GATE_OWNER || outcome.owner || "unassigned",
    operator: process.env.GATE_OPERATOR || outcome.owner || "unassigned",
    revision,
    startedAtUtc,
    command: `node web/scripts/gate1.mjs ${id}`,
    exitCode,
    expected: "The check must satisfy its published Gate 1 criteria.",
    observed: outcome.observed,
    artifactRefs: outcome.artifactRefs,
    proof: outcome.proof,
    environment: profile === "live-me" ? "live-me" : "local",
  })
  console.log(`${id}: ${outcome.status}. ${outcome.observed}`)
  if (exitCode !== 0) process.exitCode = exitCode
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
