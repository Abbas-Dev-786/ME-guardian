import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

const root = process.cwd()
const output = resolve(root, "web/shared/abi")
await mkdir(output, { recursive: true })
for (const name of [
  "IdentityAttestationRegistry",
  "AgentPassportRegistry",
  "GuardianVault",
]) {
  const artifact = JSON.parse(
    await readFile(
      resolve(root, "contracts/out", `${name}.sol`, `${name}.json`),
      "utf8"
    )
  )
  if (!Array.isArray(artifact.abi)) throw new Error(`ABI missing for ${name}`)
  await writeFile(
    join(output, `${name}.json`),
    JSON.stringify(artifact.abi, null, 2) + "\n"
  )
}
