import { createMeSdk } from "./sdk.mjs"
import { lookupMeAssociation } from "./me-lookup.mjs"

try {
  const [address, network, layer] = process.argv.slice(2)
  const sdk = await createMeSdk(network)
  const result = await lookupMeAssociation({ sdk, address, network, layer })
  process.stdout.write(JSON.stringify(result))
} catch {
  process.exitCode = 1
}
