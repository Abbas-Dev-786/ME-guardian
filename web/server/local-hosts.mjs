import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { getAddress } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { createGatewayD1 } from "./d1/gateway-client.mjs"

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{32,256}$/
const WEI = /^[1-9]\d*$/

// Each local role process runs one hosted Worker. A role gets the D1 token for
// its own database only and the one private key that role is allowed to hold.
export const roles = {
  signer: {
    workerPath: "../cloudflare/payment-signer-worker.mjs",
    portName: "GUARDIAN_SIGNER_PORT",
    defaultPort: 4311,
    authTokenName: "GUARDIAN_SIGNER_AUTH_TOKEN",
    serviceTokenName: "GUARDIAN_SIGNER_SERVICE_TOKEN",
    database: "identity",
    binding: "GUARDIAN_IDENTITY_DB",
    databaseTokenName: "GUARDIAN_D1_IDENTITY_TOKEN",
    keyName: "GUARDIAN_AGENT_PRIVATE_KEY",
    required: ["GUARDIAN_EXPECTED_OWNER", "GUARDIAN_AGENT_ID"],
  },
  relayer: {
    workerPath: "../cloudflare/payment-relayer-worker.mjs",
    portName: "GUARDIAN_RELAYER_PORT",
    defaultPort: 4312,
    authTokenName: "GUARDIAN_RELAYER_AUTH_TOKEN",
    serviceTokenName: "GUARDIAN_RELAYER_SERVICE_TOKEN",
    database: "identity",
    binding: "GUARDIAN_IDENTITY_DB",
    databaseTokenName: "GUARDIAN_D1_IDENTITY_TOKEN",
    keyName: "GUARDIAN_RELAYER_PRIVATE_KEY",
    required: [
      "GUARDIAN_EXPECTED_OWNER",
      "GUARDIAN_RELAYER_GAS_LIMIT",
      "GUARDIAN_RELAYER_MAX_COST_WEI",
      "GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI",
    ],
    positiveIntegers: [
      "GUARDIAN_RELAYER_GAS_LIMIT",
      "GUARDIAN_RELAYER_MAX_COST_WEI",
      "GUARDIAN_RELAYER_MAX_FEE_PER_GAS_WEI",
    ],
  },
  // The only role that holds the issuer key. It reads the chain and signs
  // claims; it has no database.
  identity: {
    workerPath: "../cloudflare/identity-local-worker.mjs",
    portName: "GUARDIAN_IDENTITY_PORT",
    defaultPort: 4314,
    authTokenName: "GUARDIAN_IDENTITY_AUTH_TOKEN",
    serviceTokenName: "GUARDIAN_IDENTITY_SERVICE_TOKEN",
    keyName: "GUARDIAN_ISSUER_PRIVATE_KEY",
    required: ["EXPECTED_EVM_CHAIN_ID", "EVM_RPC_URL"],
  },
  jobs: {
    workerPath: "../cloudflare/payment-jobs-worker.mjs",
    portName: "GUARDIAN_JOBS_PORT",
    defaultPort: 4313,
    authTokenName: "GUARDIAN_JOBS_AUTH_TOKEN",
    serviceTokenName: "GUARDIAN_JOBS_SERVICE_TOKEN",
    database: "jobs",
    binding: "GUARDIAN_JOBS_DB",
    databaseTokenName: "GUARDIAN_D1_JOBS_TOKEN",
    required: ["GUARDIAN_EXPECTED_OWNER", "EXPECTED_EVM_CHAIN_ID"],
  },
}

// Returns { port, env } for a role, or throws a message that names the
// problem without echoing any secret value.
export function buildHostEnv(roleName, source = process.env) {
  const role = roles[roleName]
  if (!role) throw new Error(`Unknown local role: ${roleName}`)
  for (const name of role.required)
    if (!source[name]) throw new Error(`${roleName} host needs ${name}`)
  for (const name of role.positiveIntegers || [])
    if (!WEI.test(source[name]))
      throw new Error(`${roleName} host needs ${name} as a positive integer`)
  const authToken = source[role.authTokenName]
  if (!TOKEN_FORMAT.test(authToken || ""))
    throw new Error(
      `${roleName} host needs ${role.authTokenName} of 32 to 256 letters, digits, "-" or "_"`
    )
  if (role.database && !source[role.databaseTokenName])
    throw new Error(`${roleName} host needs ${role.databaseTokenName}`)
  const port = Number(source[role.portName] || role.defaultPort)
  const env = { ...source }
  env[role.serviceTokenName] = authToken
  if (role.database)
    env[role.binding] = createGatewayD1({
      url: source.GUARDIAN_D1_URL || "http://127.0.0.1:4320",
      token: source[role.databaseTokenName],
      database: role.database,
    })
  // A role must not hold another role's database token or private key.
  for (const other of Object.values(roles)) {
    if (
      other.databaseTokenName &&
      other.databaseTokenName !== role.databaseTokenName
    )
      delete env[other.databaseTokenName]
    if (other.keyName && other.keyName !== role.keyName)
      delete env[other.keyName]
  }
  if (roleName !== "identity") delete env.GUARDIAN_ISSUER_PRIVATE_KEY
  if (role.keyName) {
    const key = source[role.keyName]
    if (!/^0x[0-9a-fA-F]{64}$/.test(key || ""))
      throw new Error(`${roleName} host needs ${role.keyName}`)
    const address = getAddress(privateKeyToAccount(key).address)
    if (
      source.GUARDIAN_EXPECTED_OWNER &&
      address === getAddress(source.GUARDIAN_EXPECTED_OWNER)
    )
      throw new Error(`${roleName} key must be distinct from the owner`)
    if (roleName === "relayer") {
      if (
        source.GUARDIAN_EXPECTED_RELAYER_ADDRESS &&
        getAddress(source.GUARDIAN_EXPECTED_RELAYER_ADDRESS) !== address
      )
        throw new Error("Relayer key does not match its expected address")
      env.GUARDIAN_EXPECTED_RELAYER_ADDRESS = address
    }
  }
  if (!env.GUARDIAN_DEPLOYMENT_JSON && source.GUARDIAN_PROFILE)
    env.GUARDIAN_DEPLOYMENT_JSON = readFileSync(
      join(repositoryRoot, "deployments", `${source.GUARDIAN_PROFILE}.json`),
      "utf8"
    )
  if (!env.GUARDIAN_PLATFORM_JSON && source.GUARDIAN_PROFILE) {
    try {
      env.GUARDIAN_PLATFORM_JSON = readFileSync(
        join(
          repositoryRoot,
          "deployments",
          `platform-${source.GUARDIAN_PROFILE}.json`
        ),
        "utf8"
      )
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  return { port, env, workerPath: role.workerPath }
}
