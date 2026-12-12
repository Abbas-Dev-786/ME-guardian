import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { keccak256 } from "viem"

const names = [
  "IdentityAttestationRegistry",
  "AgentPassportRegistry",
  "GuardianVault",
]
const build = JSON.parse(
  await readFile(resolve("web/shared/abi/build.json"), "utf8")
)
const artifacts = {}

for (const name of names) {
  const artifact = JSON.parse(
    await readFile(resolve(`contracts/out/${name}.sol/${name}.json`), "utf8")
  )
  const metadata = build.contracts?.[name]
  const sourceName = `src/${name}.sol`
  const sourceHash = artifact.metadata?.sources?.[sourceName]?.keccak256
  const bytecode = artifact.bytecode?.object
  const deployedBytecode = artifact.deployedBytecode?.object
  if (
    !metadata ||
    !sourceHash ||
    sourceHash.toLowerCase() !== metadata.sourceHash.toLowerCase() ||
    !/^0x([0-9a-f]{2})+$/i.test(bytecode || "") ||
    !/^0x([0-9a-f]{2})+$/i.test(deployedBytecode || "") ||
    keccak256(bytecode).toLowerCase() !==
      metadata.creationBytecodeHash.toLowerCase()
  )
    throw new Error(`${name} artifact does not match the recorded build`)
  artifacts[name] = {
    abi: artifact.abi,
    bytecode,
    deployedBytecode,
    immutableReferences: artifact.deployedBytecode.immutableReferences || {},
    metadata: {
      compiler: artifact.metadata.compiler.version,
      evmVersion: artifact.metadata.settings.evmVersion,
      sourceHash,
      creationBytecodeHash: metadata.creationBytecodeHash,
      runtimeTemplateHash: metadata.runtimeTemplateHash,
    },
  }
}

await writeFile(
  resolve("web/shared/arena-deployment-artifacts.json"),
  JSON.stringify({ chainId: 400, contracts: artifacts }, null, 2) + "\n"
)
console.log("Exported verified ME testnet deployment artifacts.")
