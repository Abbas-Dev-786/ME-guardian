import { readFile } from "node:fs/promises"
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  keccak256,
  stringToHex,
} from "viem"
import { privateKeyToAccount } from "viem/accounts"
import identityAbi from "../shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
import { parsePlatformManifest } from "../server/vaults/platform.mjs"

// Registers the claim issuer on a registry set's identity registry. Only the
// registry admin can do this (decision D6). The script checks that ADMIN_KEY is
// that admin before sending anything, and shows the change first.
//
//   ADMIN_KEY=0x... node web/scripts/register-issuer.mjs \
//     --platform deployments/platform-live-me.json --set set-1 \
//     --issuer 0xIssuerSignerAddress --rpc https://beta-hub-8545.explorer-testnet.me [--send]
//
// Without --send it only prints what it would do.
const args = process.argv.slice(2)
const option = (name) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}
const key = process.env.ADMIN_KEY
if (!/^0x[0-9a-fA-F]{64}$/.test(key || ""))
  throw new Error("Set ADMIN_KEY to the registry admin private key")
const rpc = option("rpc")
if (!rpc) throw new Error("Pass --rpc")
const client = createPublicClient({ transport: http(rpc) })
const chainId = await client.getChainId()
const platform = parsePlatformManifest(
  await readFile(option("platform") || "", "utf8"),
  chainId
)
const set = platform.registrySets.find(
  (s) => s.id === (option("set") || "set-1")
)
if (!set) throw new Error("Unknown registry set")
const issuer = getAddress(option("issuer") || "")
const issuerId =
  option("issuer-id") ||
  keccak256(stringToHex("Guardian Phase 1 testnet attester"))
const admin = privateKeyToAccount(key)
const onChainAdmin = await client.readContract({
  address: set.identityRegistry,
  abi: identityAbi,
  functionName: "admin",
})
if (getAddress(onChainAdmin) !== admin.address)
  throw new Error(
    `ADMIN_KEY is ${admin.address}, but the registry admin is ${onChainAdmin}`
  )
if (issuer === admin.address)
  throw new Error("The issuer signer must not be the admin key")
const [current, epoch] = await client.readContract({
  address: set.identityRegistry,
  abi: identityAbi,
  functionName: "issuers",
  args: [issuerId],
})
console.log(
  JSON.stringify(
    {
      chainId,
      identityRegistry: set.identityRegistry,
      issuerId,
      currentSigner: current,
      currentEpoch: epoch.toString(),
      newSigner: issuer,
    },
    null,
    2
  )
)
if (getAddress(current) === issuer) {
  console.log("Already registered. Nothing to do.")
} else if (!args.includes("--send")) {
  console.log("Dry run. Re-run with --send to register.")
} else {
  const wallet = createWalletClient({ account: admin, transport: http(rpc) })
  const hash = await wallet.writeContract({
    address: set.identityRegistry,
    abi: identityAbi,
    functionName: "rotateIssuer",
    args: [issuerId, issuer],
    chain: null,
  })
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== "success") throw new Error("rotateIssuer reverted")
  console.log(`Registered in ${hash}`)
}
