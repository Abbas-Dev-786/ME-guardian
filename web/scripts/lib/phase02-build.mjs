import { getAddress, keccak256, toHex } from "viem"
import { runtimeMatches } from "./chain.mjs"
import { contractNames } from "./deploy.mjs"

export function deploymentPrefix(artifacts) {
  const inputs = Object.keys(artifacts)
    .sort()
    .map((key) => [key, artifacts[key].bytecode.object])
  return `Phase 02 ${keccak256(toHex(JSON.stringify(inputs)))} `
}

export function smokePrefix(manifest) {
  return `Phase 02 smoke ${getAddress(manifest.vault)} `
}

export function enrollmentIssuerId(manifest) {
  if (!/^0x[0-9a-f]{64}$/i.test(manifest.issuer?.id))
    throw new Error("Missing deployment issuer ID")
  return manifest.issuer.id
}

// Refuse stale compiler inputs before any smoke transaction is queued.
export async function verifyBuild(ctx, manifest) {
  for (const [key, artifact] of Object.entries(ctx.artifacts)) {
    const record = manifest.contracts?.[contractNames[key]]
    if (
      !record ||
      record.artifactBytecodeHash !== keccak256(artifact.bytecode.object)
    )
      throw new Error(`${key} build differs from deployment; redeploy first`)
    if (getAddress(record.address) !== getAddress(manifest[key]))
      throw new Error(`${key} address mismatch`)
    const runtime = await ctx.client.getCode({ address: record.address })
    if (
      !runtime ||
      !runtimeMatches(artifact, runtime) ||
      keccak256(runtime) !== record.runtimeHash
    )
      throw new Error(`${key} runtime differs from verified deployment`)
  }
}
