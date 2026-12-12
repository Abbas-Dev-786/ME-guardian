import { getCloudflareContext } from "@opennextjs/cloudflare"
import {
  createPublicClient,
  decodeFunctionData,
  getAddress,
  http,
  keccak256,
  stringToHex,
  verifyMessage,
  zeroAddress,
} from "viem"
import identityAbi from "@/shared/abi/IdentityAttestationRegistry.json" with { type: "json" }
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import deploymentArtifacts from "@/shared/arena-deployment-artifacts.json" with { type: "json" }
import { arenaDeploymentMessage } from "@/shared/arena-deployment.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const issuerId = keccak256(stringToHex("Guardian Phase 05 arena issuer"))
const noStore = { "Cache-Control": "no-store, private" }
const json = (body, status = 200) =>
  Response.json(body, { status, headers: noStore })

function transactionHash(value) {
  return typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value)
}

async function receiptFor(client, hash, owner, { creation = false } = {}) {
  if (!transactionHash(hash)) throw new Error("Invalid transaction hash")
  const [receipt, transaction] = await Promise.all([
    client.getTransactionReceipt({ hash }),
    client.getTransaction({ hash }),
  ])
  if (
    receipt.status !== "success" ||
    receipt.from.toLowerCase() !== owner.toLowerCase() ||
    transaction.from.toLowerCase() !== owner.toLowerCase() ||
    (creation && transaction.to !== null)
  )
    throw new Error("Deployment transaction verification failed")
  const block = await client.getBlock({ blockNumber: receipt.blockNumber })
  if (block.hash !== receipt.blockHash || transaction.blockHash !== block.hash)
    throw new Error("Deployment transaction is not canonical")
  return { receipt, transaction }
}

function runtimeMatches(artifact, actual) {
  const expected = artifact.deployedBytecode
  if (
    typeof expected !== "string" ||
    typeof actual !== "string" ||
    !/^0x[0-9a-f]*$/i.test(actual) ||
    expected.length !== actual.length
  )
    return false
  const template = expected.slice(2).toLowerCase().split("")
  const runtime = actual.slice(2).toLowerCase().split("")
  const references = Object.values(artifact.immutableReferences).flat()
  for (const reference of references) {
    for (
      let index = reference.start * 2;
      index < (reference.start + reference.length) * 2;
      index++
    ) {
      template[index] = "0"
      runtime[index] = "0"
    }
  }
  return template.join("") === runtime.join("")
}

async function context() {
  const { env } = await getCloudflareContext({ async: true })
  if (!env.GUARDIAN_IDENTITY_DB)
    throw new Error("Cloudflare D1 binding is unavailable")
  if (
    Number(env.EXPECTED_EVM_CHAIN_ID) !== 400 ||
    !env.EVM_RPC_URL ||
    !env.GUARDIAN_EXPECTED_OWNER ||
    !env.GUARDIAN_ARENA_ISSUER_PRIVATE_KEY
  )
    throw new Error("Arena deployment settings are not configured")
  const { privateKeyToAccount } = await import("viem/accounts")
  const issuerAddress = privateKeyToAccount(
    env.GUARDIAN_ARENA_ISSUER_PRIVATE_KEY.trim()
  ).address
  if (
    !env.GUARDIAN_ARENA_ISSUER_ADDRESS ||
    getAddress(issuerAddress) !== getAddress(env.GUARDIAN_ARENA_ISSUER_ADDRESS)
  )
    throw new Error("Arena issuer address does not match its private key")
  const client = createPublicClient({
    transport: http(env.EVM_RPC_URL, {
      fetchOptions: {
        headers: {
          accept: "application/json",
          "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
        },
      },
      timeout: 15_000,
      retryCount: 1,
    }),
  })
  if ((await client.getChainId()) !== 400)
    throw new Error("Configured RPC is not ME testnet")
  return {
    env,
    db: env.GUARDIAN_IDENTITY_DB,
    client,
    owner: getAddress(env.GUARDIAN_EXPECTED_OWNER),
    issuerAddress: getAddress(issuerAddress),
    agentSignerAddress: getAddress(env.GUARDIAN_ARENA_AGENT_SIGNER_ADDRESS),
    relayerAddress: getAddress(env.GUARDIAN_ARENA_RELAYER_ADDRESS),
    payeeAddress: getAddress(env.GUARDIAN_ARENA_PAYEE_ADDRESS),
    payeeId: env.GUARDIAN_ARENA_PAYEE_ID,
    rpcUrl: env.EVM_RPC_URL,
  }
}

export async function GET() {
  try {
    const {
      db,
      owner,
      issuerAddress,
      agentSignerAddress,
      relayerAddress,
      payeeAddress,
      payeeId,
      client,
      rpcUrl,
    } = await context()
    const row = await db
      .prepare(
        "SELECT deployment_json,updated_at FROM guardian_arena_deployment WHERE singleton=1"
      )
      .first()
    const checkpoint = await client.getBlock({ blockTag: "latest" })
    return json({
      chainId: 400,
      owner,
      issuerId,
      issuerAddress,
      agentSignerAddress,
      relayerAddress,
      payeeAddress,
      payeeId,
      limits: {
        maxPaymentBaseUnits: "1000000000000",
        maxOutflowBaseUnits: "10000000000000",
      },
      rpcUrl,
      checkpoint: {
        number: checkpoint.number.toString(),
        hash: checkpoint.hash,
      },
      deployment: row ? JSON.parse(row.deployment_json) : null,
      updatedAt: row ? Number(row.updated_at) : null,
    })
  } catch (error) {
    console.error(
      "Arena deployment setup unavailable:",
      error instanceof Error ? error.message : "unknown error"
    )
    return json({ error: "Arena deployment setup is not configured." }, 503)
  }
}

export async function POST(request) {
  try {
    const {
      db,
      client,
      env,
      owner: expectedOwner,
      issuerAddress,
      agentSignerAddress,
      relayerAddress,
      payeeAddress,
      payeeId,
    } = await context()
    const origin = request.headers.get("origin")
    const host = request.headers.get("host")
    if (!origin || new URL(origin).host !== host)
      return json({ error: "Request origin is not allowed." }, 403)
    const input = await request.json()
    const manifest = {
      chainId: Number(input.chainId),
      owner: getAddress(input.owner),
      identityRegistry: getAddress(input.identityRegistry),
      passportRegistry: getAddress(input.passportRegistry),
      vault: getAddress(input.vault),
      issuerId: String(input.issuerId),
      issuerAddress: getAddress(input.issuerAddress),
      agentSignerAddress: getAddress(input.agentSignerAddress),
      relayerAddress: getAddress(input.relayerAddress),
      payeeAddress: getAddress(input.payeeAddress),
      payeeId: String(input.payeeId),
      transactions: input.transactions,
    }
    if (
      manifest.chainId !== 400 ||
      manifest.owner !== expectedOwner ||
      manifest.issuerAddress === expectedOwner ||
      manifest.issuerId.toLowerCase() !== issuerId.toLowerCase() ||
      manifest.issuerAddress !== issuerAddress ||
      manifest.agentSignerAddress !== agentSignerAddress ||
      manifest.relayerAddress !== relayerAddress ||
      manifest.payeeAddress !== payeeAddress ||
      manifest.payeeId.toLowerCase() !== payeeId.toLowerCase() ||
      !manifest.transactions ||
      ![
        "identityRegistry",
        "passportRegistry",
        "linkPassportRegistry",
        "rotateIssuer",
        "vault",
      ].every((key) => transactionHash(manifest.transactions[key]))
    )
      return json({ error: "Arena deployment manifest is incomplete." }, 400)

    const signedText = arenaDeploymentMessage(manifest)
    if (
      typeof input.signature !== "string" ||
      !(await verifyMessage({
        address: expectedOwner,
        message: signedText,
        signature: input.signature,
      }))
    )
      return json({ error: "The configured owner signature is required." }, 403)

    const [identityTx, passportTx, linkTx, rotateTx, vaultTx] =
      await Promise.all([
        receiptFor(
          client,
          manifest.transactions.identityRegistry,
          expectedOwner,
          {
            creation: true,
          }
        ),
        receiptFor(
          client,
          manifest.transactions.passportRegistry,
          expectedOwner,
          {
            creation: true,
          }
        ),
        receiptFor(
          client,
          manifest.transactions.linkPassportRegistry,
          expectedOwner
        ),
        receiptFor(client, manifest.transactions.rotateIssuer, expectedOwner),
        receiptFor(client, manifest.transactions.vault, expectedOwner, {
          creation: true,
        }),
      ])
    const production = JSON.parse(env.GUARDIAN_DEPLOYMENT_JSON || "null")
    if (
      !production?.vault ||
      manifest.vault.toLowerCase() === production.vault.toLowerCase() ||
      manifest.identityRegistry.toLowerCase() ===
        production.identityRegistry?.toLowerCase() ||
      manifest.passportRegistry.toLowerCase() ===
        production.passportRegistry?.toLowerCase()
    )
      return json(
        { error: "Arena contracts must be separate from production." },
        409
      )
    if (
      identityTx.receipt.contractAddress?.toLowerCase() !==
        manifest.identityRegistry.toLowerCase() ||
      passportTx.receipt.contractAddress?.toLowerCase() !==
        manifest.passportRegistry.toLowerCase() ||
      vaultTx.receipt.contractAddress?.toLowerCase() !==
        manifest.vault.toLowerCase()
    )
      return json({ error: "Deployment receipt addresses do not match." }, 400)

    const linkCall = decodeFunctionData({
      abi: identityAbi,
      data: linkTx.transaction.input,
    })
    const rotateCall = decodeFunctionData({
      abi: identityAbi,
      data: rotateTx.transaction.input,
    })
    if (
      linkTx.transaction.to?.toLowerCase() !==
        manifest.identityRegistry.toLowerCase() ||
      linkCall.functionName !== "setPassportRegistry" ||
      getAddress(linkCall.args[0]) !== manifest.passportRegistry ||
      rotateTx.transaction.to?.toLowerCase() !==
        manifest.identityRegistry.toLowerCase() ||
      rotateCall.functionName !== "rotateIssuer" ||
      rotateCall.args[0].toLowerCase() !== issuerId.toLowerCase() ||
      getAddress(rotateCall.args[1]) !== issuerAddress
    )
      return json(
        { error: "Registry configuration transactions do not match." },
        400
      )

    const [
      admin,
      passportRegistry,
      passportIdentity,
      vaultOwner,
      vaultPassport,
      asset,
      identityCode,
      passportCode,
      vaultCode,
    ] = await Promise.all([
      client.readContract({
        address: manifest.identityRegistry,
        abi: identityAbi,
        functionName: "admin",
      }),
      client.readContract({
        address: manifest.identityRegistry,
        abi: identityAbi,
        functionName: "passportRegistry",
      }),
      client.readContract({
        address: manifest.passportRegistry,
        abi: passportAbi,
        functionName: "identityRegistry",
      }),
      client.readContract({
        address: manifest.vault,
        abi: vaultAbi,
        functionName: "owner",
      }),
      client.readContract({
        address: manifest.vault,
        abi: vaultAbi,
        functionName: "passportRegistry",
      }),
      client.readContract({
        address: manifest.vault,
        abi: vaultAbi,
        functionName: "supportedAsset",
      }),
      client.getCode({ address: manifest.identityRegistry }),
      client.getCode({ address: manifest.passportRegistry }),
      client.getCode({ address: manifest.vault }),
    ])
    const [currentIssuer, currentEpoch] = await client.readContract({
      address: manifest.identityRegistry,
      abi: identityAbi,
      functionName: "issuers",
      args: [issuerId],
    })
    if (
      getAddress(admin) !== expectedOwner ||
      getAddress(passportRegistry) !== manifest.passportRegistry ||
      getAddress(passportIdentity) !== manifest.identityRegistry ||
      getAddress(vaultOwner) !== expectedOwner ||
      getAddress(vaultPassport) !== manifest.passportRegistry ||
      getAddress(asset) !== zeroAddress ||
      getAddress(currentIssuer) !== issuerAddress ||
      currentEpoch !== 1n ||
      !runtimeMatches(
        deploymentArtifacts.contracts.IdentityAttestationRegistry,
        identityCode
      ) ||
      !runtimeMatches(
        deploymentArtifacts.contracts.AgentPassportRegistry,
        passportCode
      ) ||
      !runtimeMatches(deploymentArtifacts.contracts.GuardianVault, vaultCode)
    )
      return json(
        { error: "Arena contract configuration readback failed." },
        409
      )

    const confirmations = Math.max(1, Number(env.CONFIRMATIONS) || 1)
    const latestBlock = await client.getBlockNumber()
    const earliestDeploymentBlock = [
      identityTx.receipt.blockNumber,
      passportTx.receipt.blockNumber,
      linkTx.receipt.blockNumber,
      rotateTx.receipt.blockNumber,
      vaultTx.receipt.blockNumber,
    ].reduce((earliest, block) => (block < earliest ? block : earliest))
    if (latestBlock - earliestDeploymentBlock + 1n < BigInt(confirmations))
      return json(
        { error: "Wait for the configured ME testnet confirmations." },
        409
      )

    const deployment = {
      ...manifest,
      status: "deployed-awaiting-agent-and-payee-setup",
      asset: { address: zeroAddress, symbol: "MEC", decimals: 18 },
      contracts: {
        identityRegistry: {
          runtimeHash: keccak256(identityCode),
          ...deploymentArtifacts.contracts.IdentityAttestationRegistry.metadata,
        },
        passportRegistry: {
          runtimeHash: keccak256(passportCode),
          ...deploymentArtifacts.contracts.AgentPassportRegistry.metadata,
        },
        vault: {
          runtimeHash: keccak256(vaultCode),
          ...deploymentArtifacts.contracts.GuardianVault.metadata,
        },
      },
      confirmations,
      transactions: Object.fromEntries(
        Object.entries(manifest.transactions).map(([key, hash]) => [
          key,
          hash.toLowerCase(),
        ])
      ),
      verifiedAt: new Date().toISOString(),
    }
    const prior = await db
      .prepare(
        "SELECT deployment_json FROM guardian_arena_deployment WHERE singleton=1"
      )
      .first()
    if (prior) {
      const previous = JSON.parse(prior.deployment_json)
      if (
        previous.vault?.toLowerCase() === deployment.vault.toLowerCase() &&
        previous.transactions?.vault?.toLowerCase() ===
          deployment.transactions.vault.toLowerCase()
      )
        return json({ deployment: previous })
      return json(
        {
          error:
            "An arena deployment is already recorded; use a new release process.",
        },
        409
      )
    }
    await db
      .prepare(
        `INSERT INTO guardian_arena_deployment
          (singleton,chain_id,owner_address,identity_registry,passport_registry,vault_address,issuer_id,issuer_address,deployment_json,owner_signature,updated_at)
         VALUES (1,400,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(singleton) DO NOTHING`
      )
      .bind(
        expectedOwner.toLowerCase(),
        manifest.identityRegistry.toLowerCase(),
        manifest.passportRegistry.toLowerCase(),
        manifest.vault.toLowerCase(),
        issuerId.toLowerCase(),
        issuerAddress.toLowerCase(),
        JSON.stringify(deployment),
        input.signature,
        Date.now()
      )
      .run()
    return json({ deployment })
  } catch (error) {
    console.error(
      "Arena deployment verification failed:",
      error instanceof Error ? error.message : "unknown error"
    )
    return json({ error: "Arena deployment verification failed." }, 400)
  }
}
