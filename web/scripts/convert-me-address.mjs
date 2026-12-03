import { getAddress } from "viem"
import { createMeSdk } from "../server/identity/sdk.mjs"

async function main() {
  if (process.argv.length !== 3) {
    throw new Error(
      "Usage: node web/scripts/convert-me-address.mjs <0x-address>"
    )
  }
  const address = getAddress(process.argv[2])
  const sdk = await createMeSdk("testnet")
  console.log(sdk.wallet.convert0xToMeAddress(address))
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
