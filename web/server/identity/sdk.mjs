import { createRequire } from "node:module"

// The SDK's CommonJS bundle runs on Node 24. Its ESM bundle references
// __dirname asynchronously and crashes in Node.
const require = createRequire(import.meta.url)
const { MetaEarthSDK } = require("meta-earth-js-sdk")

export async function createMeSdk(network) {
  if (network !== "testnet" && network !== "mainnet") {
    throw new Error("Unsupported ME network")
  }
  const sdk = new MetaEarthSDK({ config: { network } })
  await sdk.initialize()
  return sdk
}
