import build from "./abi/build.json" with { type: "json" }
import previous from "./abi/previous-vault-builds.json" with { type: "json" }

// The GuardianVault creation code this repository ships. New vaults are
// created only through a factory pinned to this hash.
export const currentVaultCreationHash =
  build.contracts.GuardianVault.creationBytecodeHash.toLowerCase()

// Every vault build a registry set's factory may be pinned to: the current
// build and the earlier, ABI-compatible builds that live factories still
// deploy. A factory pinned to anything else is rejected.
export const acceptedVaultCreationHashes = new Set([
  currentVaultCreationHash,
  ...previous.builds.map((entry) => entry.creationBytecodeHash.toLowerCase()),
])

// The registry set new vaults are created through: the most recently listed
// set whose factory deploys the current build, or null if none does.
export function currentBuildSet(platform) {
  const sets = platform.registrySets.filter(
    (set) =>
      set.factory.vaultCreationCodeHash.toLowerCase() ===
      currentVaultCreationHash
  )
  return sets.at(-1) ?? null
}
