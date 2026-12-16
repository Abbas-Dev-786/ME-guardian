import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { createPublicClient, createWalletClient, http, keccak256 } from "viem"
import { privateKeyToAccount } from "viem/accounts"

// Deploys one registry set (identity registry, passport registry, vault factory)
// to a LOCAL chain and writes a platform manifest for it.
//
// This script refuses any chain except 31337. Shared-chain registries need a
// Guardian-controlled 2-of-3 multisig as admin, which is not set up yet; a
// single key must not be the admin there.
//
//   LOCAL_ADMIN_KEY=0x… node web/scripts/deploy-registry-set.mjs \
//     --rpc http://127.0.0.1:8545 --out deployments/platform-local.json

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}
const rpc = option("rpc", "http://127.0.0.1:8545")
const out = resolve(option("out", "deployments/platform-local.json"))
const setId = option("id", "local-1")
const key = process.env.LOCAL_ADMIN_KEY
if (!/^0x[0-9a-fA-F]{64}$/.test(key || ""))
  throw new Error("Set LOCAL_ADMIN_KEY to a local test private key")

const client = createPublicClient({ transport: http(rpc) })
const chainId = await client.getChainId()
if (chainId !== 31337)
  throw new Error(
    `Refusing to deploy on chain ${chainId}: only local chain 31337 is allowed until the multisig admin exists`
  )
const admin = privateKeyToAccount(key)
const wallet = createWalletClient({ account: admin, transport: http(rpc) })

async function artifact(name) {
  return JSON.parse(
    await readFile(
      resolve("contracts/out", `${name}.sol`, `${name}.json`),
      "utf8"
    )
  )
}

async function deploy(name, constructorArgs) {
  const { abi, bytecode } = await artifact(name)
  const hash = await wallet.deployContract({
    abi,
    bytecode: bytecode.object,
    args: constructorArgs,
    chain: null,
  })
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== "success") throw new Error(`${name} deploy failed`)
  return receipt
}

const identity = (await deploy("IdentityAttestationRegistry", [admin.address]))
  .contractAddress
const passport = (await deploy("AgentPassportRegistry", [identity]))
  .contractAddress
const vaultCreationCodeHash = keccak256(
  (await artifact("GuardianVault")).bytecode.object
)
const factoryReceipt = await deploy("GuardianVaultFactory", [
  passport,
  vaultCreationCodeHash,
])
const factory = factoryReceipt.contractAddress
const identityAbi = (await artifact("IdentityAttestationRegistry")).abi
const link = await wallet.writeContract({
  address: identity,
  abi: identityAbi,
  functionName: "setPassportRegistry",
  args: [passport],
  chain: null,
})
await client.waitForTransactionReceipt({ hash: link })

const manifest = {
  chainId,
  registrySets: [
    {
      id: setId,
      identityRegistry: identity,
      passportRegistry: passport,
      factory: {
        address: factory,
        runtimeHash: keccak256(await client.getCode({ address: factory })),
        vaultCreationCodeHash,
        deployBlock: Number(factoryReceipt.blockNumber),
      },
    },
  ],
}
await mkdir(dirname(out), { recursive: true })
await writeFile(out, JSON.stringify(manifest, null, 2) + "\n")
console.log(`Wrote ${out}`)
console.log(JSON.stringify(manifest.registrySets[0], null, 2))
