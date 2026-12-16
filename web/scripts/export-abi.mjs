import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { keccak256 } from "viem"

const root = process.cwd()
const output = resolve(root, "web/shared/abi")
await mkdir(output, { recursive: true })
const build = {
  source: "contracts/src",
  contracts: {},
}
for (const name of [
  "IdentityAttestationRegistry",
  "AgentPassportRegistry",
  "GuardianVault",
  "GuardianVaultFactory",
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
  const source = Object.entries(artifact.metadata.sources).find(([path]) =>
    path.endsWith(`src/${name}.sol`)
  )?.[1]
  if (!source) throw new Error(`Source metadata missing for ${name}`)
  // The owner page sends the vault creation code to the factory, which accepts
  // it only if it hashes to the factory's pinned vaultCreationCodeHash.
  if (name === "GuardianVault")
    await writeFile(
      join(output, "GuardianVault.creation.json"),
      JSON.stringify({ bytecode: artifact.bytecode.object }) + "\n"
    )
  build.contracts[name] = {
    compiler: artifact.metadata.compiler.version,
    evmVersion: artifact.metadata.settings.evmVersion,
    optimizer: artifact.metadata.settings.optimizer,
    sourceHash: source.keccak256,
    creationBytecodeHash: keccak256(artifact.bytecode.object),
    runtimeTemplateHash: keccak256(artifact.deployedBytecode.object),
  }
}
await writeFile(
  join(output, "build.json"),
  JSON.stringify(build, null, 2) + "\n"
)
