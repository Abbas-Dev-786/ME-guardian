import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isAddress,
  keccak256,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"

// Deploys one registry set (identity registry, passport registry, vault factory)
// and writes a platform manifest for it.
//
// The admin is one dedicated key (decision D6, risk accepted 2026-12-16). On any chain
// other than local 31337 the script needs --accept-single-admin-key, so a shared-chain
// deploy is always a deliberate act. Use a dedicated key that is not the owner,
// issuer, relayer or any tenant key.
//
//   ADMIN_KEY=0x... node web/scripts/deploy-registry-set.mjs \
//     --rpc http://127.0.0.1:8545 --out deployments/platform-local.json
//
// A new factory for an existing set (new vault build, same registries):
//
//   ADMIN_KEY=0x... node web/scripts/deploy-registry-set.mjs --rpc <url> \
//     --id set-2 --passport-registry 0x... --out <set-2 manifest> \
//     --accept-single-admin-key

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}
const rpc = option("rpc", "http://127.0.0.1:8545")
const out = resolve(option("out", "deployments/platform-local.json"))
const setId = option("id", "local-1")
const key = process.env.ADMIN_KEY
if (!/^0x[0-9a-fA-F]{64}$/.test(key || ""))
  throw new Error("Set ADMIN_KEY to the dedicated admin private key")

const client = createPublicClient({ transport: http(rpc) })
const chainId = await client.getChainId()
if (chainId !== 31337 && !args.includes("--accept-single-admin-key"))
  throw new Error(
    `Chain ${chainId} is not local. Re-run with --accept-single-admin-key to confirm the single admin key (D6)`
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

const vaultCreationCodeHash = keccak256(
  (await artifact("GuardianVault")).bytecode.object
)

// --passport-registry <address> deploys only a new factory for an existing
// set: same identity and passport registries (so ME ID claims, the issuer and
// agent mandates carry over), new vault build. The factory has no admin.
const existingPassport = option("passport-registry", null)
let identity, passport
if (existingPassport) {
  if (!isAddress(existingPassport))
    throw new Error("--passport-registry is not an address")
  passport = getAddress(existingPassport)
  if ((await client.getCode({ address: passport })) === undefined)
    throw new Error("--passport-registry has no code")
  identity = getAddress(
    await client.readContract({
      address: passport,
      abi: (await artifact("AgentPassportRegistry")).abi,
      functionName: "identityRegistry",
    })
  )
} else {
  identity = (await deploy("IdentityAttestationRegistry", [admin.address]))
    .contractAddress
  passport = (await deploy("AgentPassportRegistry", [identity])).contractAddress
}
const factoryReceipt = await deploy("GuardianVaultFactory", [
  passport,
  vaultCreationCodeHash,
])
const factory = factoryReceipt.contractAddress
if (!existingPassport) {
  const identityAbi = (await artifact("IdentityAttestationRegistry")).abi
  const link = await wallet.writeContract({
    address: identity,
    abi: identityAbi,
    functionName: "setPassportRegistry",
    args: [passport],
    chain: null,
  })
  await client.waitForTransactionReceipt({ hash: link })
}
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
// Print first: the contracts exist on chain even if writing the file fails.
console.log(JSON.stringify(manifest, null, 2))
await mkdir(dirname(out), { recursive: true })
await writeFile(out, JSON.stringify(manifest, null, 2) + "\n")
console.log(`Wrote ${out}`)
console.log(JSON.stringify(manifest.registrySets[0], null, 2))
