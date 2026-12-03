import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { getAddress } from "viem"
import { deploymentFromEnvironment } from "../server/verification/deployment.mjs"

const require = createRequire(import.meta.url)
const config = JSON.parse(await readFile("web/wrangler.jsonc", "utf8"))
const manifest = deploymentFromEnvironment(
  await readFile("deployments/live-me.json", "utf8"),
  Number(config.vars.EXPECTED_EVM_CHAIN_ID)
)
const status = JSON.parse(await readFile("evidence/gate1/status.json", "utf8"))[
  "ID-03"
]
const proof = status?.proof
const observed = proof?.observation
if (
  status?.status !== "PASS" ||
  status.environment !== "live-me" ||
  proof.chainId !== manifest.chainId ||
  getAddress(proof.vault) !== manifest.vault ||
  observed?.status !== "associated" ||
  getAddress(observed.address) !== getAddress(status.owner) ||
  !/^0x[0-9a-f]{64}$/i.test(observed.evidenceDigest) ||
  !/^[1-9]\d*$/.test(String(proof.agentId))
)
  throw new Error("Verified live enrollment evidence required for publication")
const vars = {
  GUARDIAN_DEPLOYMENT_JSON: JSON.stringify(manifest),
  GUARDIAN_AGENT_ID: String(proof.agentId),
  GUARDIAN_IDENTITY_OBSERVATION_JSON: JSON.stringify({
    status: observed.status,
    address: observed.address,
    evidenceDigest: observed.evidenceDigest,
    checkedAt: observed.checkedAt,
  }),
}
const binary = join(
  dirname(require.resolve("wrangler/package.json")),
  "bin/wrangler.js"
)
const result = spawnSync(
  process.execPath,
  [
    binary,
    "deploy",
    "--config",
    "web/wrangler.jsonc",
    ...Object.entries(vars).flatMap(([k, v]) => ["--var", k + ":" + v]),
  ],
  { stdio: "inherit" }
)
if (result.error) throw result.error
process.exitCode = result.status ?? 1
