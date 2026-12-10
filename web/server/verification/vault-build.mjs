import "server-only"
import { getAddress, keccak256 } from "viem"
import build from "../../shared/abi/build.json" with { type: "json" }

export async function requireCurrentVaultBuild(client, manifest, vault) {
  const record = JSON.parse(manifest).contracts?.GuardianVault
  if (
    !record ||
    getAddress(record.address) !== getAddress(vault) ||
    record.artifactBytecodeHash?.toLowerCase() !==
      build.contracts.GuardianVault.creationBytecodeHash.toLowerCase() ||
    !/^0x[0-9a-f]{64}$/i.test(record.runtimeHash || "")
  )
    throw new Error(
      "A vault deployed from the current contract build is required"
    )
  const code = await client.getCode({ address: vault })
  if (
    !code ||
    keccak256(code).toLowerCase() !== record.runtimeHash.toLowerCase()
  )
    throw new Error("Deployed vault bytecode does not match its manifest")
}
