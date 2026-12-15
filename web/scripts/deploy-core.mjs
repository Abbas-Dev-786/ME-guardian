import { execFileSync } from "node:child_process"
import { access, mkdir, readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { getAddress, zeroAddress } from "viem"
import { loadConfig } from "./lib/config.mjs"
import {
  calldata,
  deployContracts,
  liveContext,
  ownerTransaction,
  read,
  summary,
  writeJson,
} from "./lib/deploy.mjs"
import { issuerId, gateState } from "./lib/enrollment.mjs"
import { writeEvidenceArtifact } from "./lib/evidence.mjs"
import { deploymentPrefix, verifyBuild } from "./lib/phase02-build.mjs"

if (process.loadEnvFile && !process.env.GUARDIAN_PROFILE)
  process.loadEnvFile(".env")

const config = loadConfig()
if (config.profile !== "live-me")
  throw new Error("Core deployment requires the live-me profile")

const startedAtUtc = new Date().toISOString()
const revision = (() => {
  try {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim()
    return execFileSync("git", ["status", "--porcelain"], {
      encoding: "utf8",
    }).trim()
      ? `${commit}+dirty`
      : commit
  } catch {
    return "unavailable"
  }
})()

const ctx = await liveContext(config)
const labelPrefix = deploymentPrefix(ctx.artifacts)
try {
  let completedDeployment = null
  try {
    completedDeployment = JSON.parse(
      await readFile("deployments/live-me.json", "utf8")
    )
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  if (
    completedDeployment?.labelPrefix === labelPrefix &&
    completedDeployment.owner === ctx.owner &&
    completedDeployment.chainId === config.chainId
  ) {
    await verifyBuild(ctx, completedDeployment)
    console.log(
      "This build is already deployed and its runtime is verified. Continue with phase02-smoke.mjs."
    )
    ctx.close()
    process.exit(0)
  }
  let issuerPrivateKey
  const initializeIssuer = async ({ manifest }) => {
    const roles = gateState(ctx, manifest.identityRegistry)
    const issuer = await roles.role("issuer")
    issuerPrivateKey = await roles.get("role:issuer")
    const label = labelPrefix + "initialize issuer"
    let [currentSigner, currentEpoch] = await read(
      ctx,
      "identityRegistry",
      manifest.identityRegistry,
      "issuers",
      [issuerId]
    )
    let issuerRotation = null
    const operation = {
      to: manifest.identityRegistry,
      data: calldata(ctx, "identityRegistry", "rotateIssuer", [
        issuerId,
        issuer.address,
      ]),
    }
    if (currentSigner === zeroAddress) {
      issuerRotation = await ownerTransaction(ctx, label, operation)
      ;[currentSigner, currentEpoch] = await read(
        ctx,
        "identityRegistry",
        manifest.identityRegistry,
        "issuers",
        [issuerId],
        issuerRotation.blockNumber
      )
    } else if ((await ctx.queue.get(label))?.hash) {
      issuerRotation = await ownerTransaction(ctx, label, operation)
      ;[currentSigner, currentEpoch] = await read(
        ctx,
        "identityRegistry",
        manifest.identityRegistry,
        "issuers",
        [issuerId],
        issuerRotation.blockNumber
      )
    }
    if (
      getAddress(currentSigner) !== getAddress(issuer.address) ||
      currentEpoch !== 1n
    )
      throw new Error("Issuer initialization does not match epoch one")
    manifest.issuer = {
      id: issuerId,
      signer: issuer.address,
      epoch: currentEpoch,
      rotation: issuerRotation ? summary(issuerRotation) : null,
    }
  }
  const manifest = await deployContracts(ctx, {
    labelPrefix,
    beforeVault: initializeIssuer,
  })
  manifest.deploymentPhase = "02"
  manifest.revision = revision
  manifest.labelPrefix = labelPrefix
  const roles = gateState(ctx, manifest.vault)
  await roles.replace("role:issuer", issuerPrivateKey)
  const issuer = await roles.role("issuer")
  if (getAddress(issuer.address) !== getAddress(manifest.issuer.signer))
    throw new Error("Persisted issuer key differs from the deployed issuer")

  const [
    configuredAdmin,
    configuredOwner,
    configuredPassport,
    configuredAsset,
  ] = await Promise.all([
    read(ctx, "identityRegistry", manifest.identityRegistry, "admin"),
    read(ctx, "vault", manifest.vault, "owner"),
    read(ctx, "vault", manifest.vault, "passportRegistry"),
    read(ctx, "vault", manifest.vault, "supportedAsset"),
  ])
  if (
    getAddress(configuredAdmin) !== ctx.owner ||
    getAddress(configuredOwner) !== ctx.owner ||
    getAddress(configuredPassport) !== getAddress(manifest.passportRegistry) ||
    getAddress(configuredAsset) !== zeroAddress
  )
    throw new Error(
      "Deployed immutable values differ from the qualified profile"
    )

  const manifestPath = resolve("deployments/live-me.json")
  let prior = null
  try {
    prior = JSON.parse(await readFile(manifestPath, "utf8"))
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  if (prior && prior.vault !== manifest.vault) {
    const archivePath = resolve(`deployments/live-me-${prior.vault}.json`)
    try {
      await access(archivePath)
    } catch (error) {
      if (error.code !== "ENOENT") throw error
      await writeJson(archivePath, prior)
    }
  }
  await mkdir(dirname(manifestPath), { recursive: true })
  await writeJson(manifestPath, manifest)

  const evidence = {
    phase: "02",
    check: "live-core-deployment",
    status: "PASS",
    revision,
    startedAtUtc,
    completedAtUtc: new Date().toISOString(),
    command: "node --env-file-if-exists=.env web/scripts/deploy-core.mjs",
    exitCode: 0,
    environment: "live-me",
    expected:
      "Deploy the approved core contracts, link registries, and initialize the issuer at epoch one.",
    observed:
      "Constructor values and runtime bytecode were checked at confirmed receipts and latest chain state.",
    chainId: config.chainId,
    owner: ctx.owner,
    issuer: manifest.issuer,
    deployment: manifest,
    manifestPath: "deployments/live-me.json",
    artifactRefs: ["../deployments/live-me.json"],
  }
  const artifactRef = await writeEvidenceArtifact(
    resolve("evidence"),
    "phase02-live-deployment.json",
    evidence
  )
  const phasePath = resolve("evidence/phases/02.json")
  const phase = JSON.parse(await readFile(phasePath, "utf8"))
  phase.status = "IN_PROGRESS"
  phase.checkIds = {
    ...phase.checkIds,
    "live-core-deployment": "PASS",
    "live-payment-smoke": "IN_PROGRESS",
  }
  phase.revision = revision
  phase.updatedAtUtc = evidence.completedAtUtc
  phase.artifactRefs = [
    ...new Set([...(phase.artifactRefs || []), artifactRef]),
  ]
  await writeJson(phasePath, phase)

  console.log("Phase 02 core deployed and verified.")
  console.log(`Identity registry: ${manifest.identityRegistry}`)
  console.log(`Passport registry: ${manifest.passportRegistry}`)
  console.log(`Vault: ${manifest.vault}`)
  console.log(`Evidence: evidence/${artifactRef}`)
} finally {
  ctx.close()
}
