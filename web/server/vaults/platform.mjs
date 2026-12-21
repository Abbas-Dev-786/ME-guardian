import { getAddress, isAddress, keccak256, zeroAddress } from "viem"
import factoryAbi from "../../shared/abi/GuardianVaultFactory.json" with { type: "json" }
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import { acceptedVaultCreationHashes } from "../../shared/vault-builds.mjs"

// The platform manifest says which contracts the app trusts for one chain.
// Trust comes only from this file and from on-chain checks against it, never
// from an event alone: anyone can deploy a contract that emits a look-alike event.
//
// {
//   "chainId": 400,
//   "registrySets": [{
//     "id": "set-1",
//     "identityRegistry": "0x…", "passportRegistry": "0x…",
//     "factory": { "address": "0x…", "runtimeHash": "0x…",
//                  "vaultCreationCodeHash": "0x…", "deployBlock": 123 }
//   }],
//   "legacy": { "vault": "0x…", "owner": "0x…", "runtimeHash": "0x…",
//               "createdBlock": 1, "createdTx": "0x…" }   // optional
// }

const HASH = /^0x[0-9a-f]{64}$/i
const SET_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

function address(value, name) {
  if (typeof value !== "string" || !isAddress(value, { strict: false }))
    throw new Error(`Platform manifest: ${name} is not an address`)
  return getAddress(value)
}

function hash(value, name) {
  if (typeof value !== "string" || !HASH.test(value))
    throw new Error(`Platform manifest: ${name} is not a 32-byte hash`)
  return value.toLowerCase()
}

export function parsePlatformManifest(input, expectedChainId) {
  const raw = typeof input === "string" ? JSON.parse(input) : input
  if (!raw || raw.chainId !== expectedChainId)
    throw new Error("Platform manifest: unexpected chain")
  if (!Array.isArray(raw.registrySets))
    throw new Error("Platform manifest: registrySets is required")
  const seen = new Set()
  const registrySets = raw.registrySets.map((set) => {
    if (typeof set.id !== "string" || !SET_ID.test(set.id))
      throw new Error("Platform manifest: invalid registry set id")
    if (seen.has(set.id))
      throw new Error("Platform manifest: duplicate registry set id")
    seen.add(set.id)
    if (
      !Number.isSafeInteger(set.factory?.deployBlock) ||
      set.factory.deployBlock < 0
    )
      throw new Error("Platform manifest: factory.deployBlock is invalid")
    return {
      id: set.id,
      identityRegistry: address(set.identityRegistry, "identityRegistry"),
      passportRegistry: address(set.passportRegistry, "passportRegistry"),
      factory: {
        address: address(set.factory.address, "factory.address"),
        runtimeHash: hash(set.factory.runtimeHash, "factory.runtimeHash"),
        vaultCreationCodeHash: hash(
          set.factory.vaultCreationCodeHash,
          "factory.vaultCreationCodeHash"
        ),
        deployBlock: set.factory.deployBlock,
      },
    }
  })
  let legacy = null
  if (raw.legacy) {
    legacy = {
      vault: address(raw.legacy.vault, "legacy.vault"),
      owner: address(raw.legacy.owner, "legacy.owner"),
      runtimeHash: hash(raw.legacy.runtimeHash, "legacy.runtimeHash"),
      createdBlock: raw.legacy.createdBlock,
      createdTx: hash(raw.legacy.createdTx, "legacy.createdTx"),
    }
    if (!Number.isSafeInteger(legacy.createdBlock) || legacy.createdBlock < 0)
      throw new Error("Platform manifest: legacy.createdBlock is invalid")
  }
  return { chainId: raw.chainId, registrySets, legacy }
}

export class RejectedVault extends Error {
  constructor(message) {
    super(message)
    this.name = "RejectedVault"
  }
}

// Checks that the deployed factory is the one the manifest names. Run once
// per scan, not per vault.
export async function verifyFactory(client, set) {
  const code = await client.getCode({ address: set.factory.address })
  if (!code || keccak256(code).toLowerCase() !== set.factory.runtimeHash)
    throw new Error(`Factory ${set.id} bytecode does not match the manifest`)
  const [registry, codeHash] = await Promise.all([
    client.readContract({
      address: set.factory.address,
      abi: factoryAbi,
      functionName: "passportRegistry",
    }),
    client.readContract({
      address: set.factory.address,
      abi: factoryAbi,
      functionName: "vaultCreationCodeHash",
    }),
  ])
  if (getAddress(registry) !== set.passportRegistry)
    throw new Error(`Factory ${set.id} uses a different passport registry`)
  // Each set's factory is pinned to one vault build. Older sets keep the
  // ABI-compatible build they were deployed with (previous-vault-builds.json).
  if (
    codeHash.toLowerCase() !== set.factory.vaultCreationCodeHash ||
    !acceptedVaultCreationHashes.has(codeHash.toLowerCase())
  )
    throw new Error(`Factory ${set.id} deploys a different vault build`)
}

// Re-checks one vault announced by the pinned factory. Throws RejectedVault
// when the vault must be ignored; any other error is a read failure to retry.
export async function verifyFactoryVault(client, set, { vault, owner }) {
  vault = getAddress(vault)
  owner = getAddress(owner)
  const [recorded, vaultOwner, registry, asset, code] = await Promise.all([
    client.readContract({
      address: set.factory.address,
      abi: factoryAbi,
      functionName: "vaultOwner",
      args: [vault],
    }),
    client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "owner",
    }),
    client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "passportRegistry",
    }),
    client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "supportedAsset",
    }),
    client.getCode({ address: vault }),
  ])
  if (!code || code === "0x") throw new RejectedVault("Vault has no code")
  if (getAddress(recorded) !== owner)
    throw new RejectedVault("Factory does not record this owner")
  if (getAddress(vaultOwner) !== owner)
    throw new RejectedVault("Vault owner differs from the event owner")
  if (getAddress(registry) !== set.passportRegistry)
    throw new RejectedVault("Vault uses a different passport registry")
  if (getAddress(asset) !== zeroAddress)
    throw new RejectedVault("Only native-asset vaults are supported")
  return { vault, owner, asset: getAddress(asset), registrySet: set.id }
}

// The legacy vault was not created by a factory, so it keeps an exact
// runtime-code check.
export async function verifyLegacyVault(client, platform, vault) {
  const legacy = platform.legacy
  if (!legacy || getAddress(vault) !== legacy.vault)
    throw new RejectedVault("Not the legacy vault")
  const code = await client.getCode({ address: legacy.vault })
  if (!code || keccak256(code).toLowerCase() !== legacy.runtimeHash)
    throw new RejectedVault("Legacy vault bytecode does not match the manifest")
  const owner = await client.readContract({
    address: legacy.vault,
    abi: vaultAbi,
    functionName: "owner",
  })
  if (getAddress(owner) !== legacy.owner)
    throw new RejectedVault("Legacy vault owner differs from the manifest")
  return legacy
}

// Verifies any vault address against the platform: the legacy entry first,
// then each registry set whose factory recorded it. Returns the tenant record.
export async function verifyTenantVault(client, platform, vault) {
  vault = getAddress(vault)
  if (platform.legacy && platform.legacy.vault === vault) {
    const legacy = await verifyLegacyVault(client, platform, vault)
    return {
      vault,
      owner: legacy.owner,
      source: "legacy",
      registrySet: "legacy",
    }
  }
  for (const set of platform.registrySets) {
    const owner = await client.readContract({
      address: set.factory.address,
      abi: factoryAbi,
      functionName: "vaultOwner",
      args: [vault],
    })
    if (getAddress(owner) === zeroAddress) continue
    await verifyFactory(client, set)
    const result = await verifyFactoryVault(client, set, { vault, owner })
    return { ...result, source: "factory" }
  }
  throw new RejectedVault("Vault was not created by an approved factory")
}

// Builds the platform from the environment. A deployment that only has the
// single-vault manifest (GUARDIAN_DEPLOYMENT_JSON) still works: it becomes a
// platform with no registry sets and one legacy vault.
export function platformFromEnvironment(env, chainId) {
  if (env.GUARDIAN_PLATFORM_JSON)
    return parsePlatformManifest(env.GUARDIAN_PLATFORM_JSON, chainId)
  if (!env.GUARDIAN_DEPLOYMENT_JSON)
    throw new Error("Platform configuration is unavailable")
  const manifest = JSON.parse(env.GUARDIAN_DEPLOYMENT_JSON)
  const record = manifest.contracts?.GuardianVault
  if (manifest.chainId !== chainId || !record?.runtimeHash)
    throw new Error("Platform configuration is unavailable")
  return parsePlatformManifest(
    {
      chainId,
      registrySets: [],
      legacy: {
        vault: manifest.vault,
        owner: manifest.owner,
        runtimeHash: record.runtimeHash,
        createdBlock: Number(record.receipt.blockNumber),
        createdTx: manifest.deploymentTransactions.vault,
      },
    },
    chainId
  )
}

// The contracts a verified tenant vault runs against. A legacy vault uses the
// registries of the single-vault manifest; a factory vault uses its set's.
export function deploymentForTenant(platform, legacyDeployment, tenant) {
  if (tenant.source === "legacy") {
    if (!legacyDeployment)
      throw new Error("Legacy deployment configuration is unavailable")
    return { ...legacyDeployment, vault: tenant.vault }
  }
  const set = platform.registrySets.find((s) => s.id === tenant.registrySet)
  if (!set) throw new Error("Unknown registry set")
  return {
    chainId: platform.chainId,
    identityRegistry: set.identityRegistry,
    passportRegistry: set.passportRegistry,
    vault: tenant.vault,
  }
}
