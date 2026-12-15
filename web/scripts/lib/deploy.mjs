import { readFile, rename, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { operatorDatabases } from "./operator-db.mjs"
import { setTimeout as delay } from "node:timers/promises"
import {
  createPublicClient,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  toHex,
  zeroAddress,
} from "viem"
import { runtimeMatches } from "./chain.mjs"
import { walletQueue, matchesTransaction } from "./wallet-queue.mjs"

export const contractNames = {
  identityRegistry: "IdentityAttestationRegistry",
  passportRegistry: "AgentPassportRegistry",
  vault: "GuardianVault",
}
export async function writeJson(path, value) {
  const temporary = path + "." + randomUUID() + ".tmp"
  await writeFile(
    temporary,
    JSON.stringify(
      value,
      (_, v) => (typeof v === "bigint" ? v.toString() : v),
      2
    ) + "\n",
    { flag: "wx", mode: 0o600 }
  )
  await rename(temporary, path)
}

export async function liveContext(config) {
  if (
    config.profile !== "live-me" ||
    config.chainId !== 400 ||
    config.identityNetwork !== "testnet" ||
    config.identityLayer !== "hub"
  )
    throw new Error("The ME Hub testnet profile is required")
  const owner = getAddress(process.env.GUARDIAN_EXPECTED_OWNER)
  const client = createPublicClient({
    transport: http(config.rpcUrl, { timeout: 15000, retryCount: 1 }),
    cacheTime: 0,
  })
  if (
    (await client.getChainId()) !== config.chainId ||
    (await client.getBlock({ blockNumber: 1n })).hash !==
      "0xbb89ccca061f6a5353393ae17c6ea1d66c3fd1e40aaac2ab3fe71e5afc09fd9a"
  )
    throw new Error("Unexpected ME Hub testnet checkpoint")
  const { identityDb, operatorDb } = operatorDatabases()
  const artifacts = {}
  for (const [key, name] of Object.entries(contractNames))
    artifacts[key] = JSON.parse(
      await readFile(
        resolve("contracts/out", name + ".sol", name + ".json"),
        "utf8"
      )
    )
  return {
    config,
    owner,
    client,
    identityDb,
    operatorDb,
    artifacts,
    queue: walletQueue(identityDb, config.chainId, owner),
    // The gateway clients hold no connection, so there is nothing to release.
    close() {},
  }
}

export async function confirmed(ctx, hash, transaction) {
  const { client, config } = ctx
  const receipt = await client.waitForTransactionReceipt({
    hash,
    confirmations: config.confirmations,
    timeout: 90000,
  })
  const [tx, block] = await Promise.all([
    client.getTransaction({ hash }),
    client.getBlock({ blockNumber: receipt.blockNumber }),
  ])
  if (
    receipt.transactionHash !== hash ||
    receipt.status !== "success" ||
    receipt.blockHash !== block.hash ||
    tx.blockHash !== block.hash ||
    !matchesTransaction(transaction, tx)
  )
    throw new Error("Receipt or transaction differs from the planned operation")
  return receipt
}

export function summary(receipt) {
  return {
    hash: receipt.transactionHash,
    status: receipt.status,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    from: receipt.from,
    to: receipt.to,
    gasUsed: receipt.gasUsed,
    effectiveGasPrice: receipt.effectiveGasPrice,
  }
}

export async function ownerTransaction(
  ctx,
  label,
  { to, data = "0x", value = 0n }
) {
  const { owner, client, queue } = ctx
  let row = await queue.get(label)
  const expected = {
    from: owner,
    ...(to ? { to } : {}),
    data,
    value: toHex(value),
  }
  if (!row) {
    const nonce = await client.getTransactionCount({
      address: owner,
      blockTag: "pending",
    })
    const gas = await client.estimateGas({ account: owner, to, data, value })
    const gasPrice = await client.getGasPrice()
    if (
      (await client.getBalance({ address: owner })) <
      value + (gas * gasPrice * 12n) / 10n
    )
      throw new Error("Insufficient testnet gas for " + label)
    row = await queue.prepare(label, {
      ...expected,
      nonce: toHex(nonce),
      gas: toHex((gas * 12n + 9n) / 10n),
      chainId: toHex(ctx.config.chainId),
    })
  } else {
    row = await queue.prepare(label, { ...row.transaction, ...expected })
  }
  if (!row.hash)
    console.log(
      "Awaiting owner review at " + ctx.config.origin + "/owner — " + label
    )
  while (!row.hash) {
    await delay(2000)
    row = await queue.get(label)
  }
  return confirmed(ctx, row.hash, row.transaction)
}

export function calldata(ctx, contract, functionName, args = []) {
  return encodeFunctionData({
    abi: ctx.artifacts[contract].abi,
    functionName,
    args,
  })
}
export function read(
  ctx,
  contract,
  address,
  functionName,
  args = [],
  blockNumber
) {
  return ctx.client.readContract({
    address,
    abi: ctx.artifacts[contract].abi,
    functionName,
    args,
    blockNumber,
  })
}

async function deployOne(ctx, manifest, key, labelPrefix) {
  const { artifacts, owner, client } = ctx
  const name = contractNames[key]
  const args =
    key === "identityRegistry"
      ? [owner]
      : key === "passportRegistry"
        ? [manifest.identityRegistry]
        : [owner, manifest.passportRegistry, zeroAddress]
  const artifact = artifacts[key]
  const data = encodeDeployData({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    args,
  })
  const receipt = await ownerTransaction(ctx, labelPrefix + "Deploy " + name, {
    data,
  })
  const address = getAddress(receipt.contractAddress)
  const runtime = await client.getCode({
    address,
    blockNumber: receipt.blockNumber,
  })
  if (
    !runtimeMatches(artifact, runtime) ||
    !runtimeMatches(artifact, await client.getCode({ address }))
  )
    throw new Error(name + " runtime mismatch")
  manifest[key] = address
  manifest.contracts[name] = {
    address,
    constructorArgs: args,
    compiler: artifact.metadata.compiler.version,
    evmVersion: artifact.metadata.settings.evmVersion,
    sourceHash: Object.entries(artifact.metadata.sources).find(([path]) =>
      path.endsWith("src/" + name + ".sol")
    )?.[1].keccak256,
    artifactBytecodeHash: keccak256(artifact.bytecode.object),
    creationDataHash: keccak256(data),
    runtimeHash: keccak256(runtime),
    receipt: summary(receipt),
  }
}

export async function deployContracts(
  ctx,
  { labelPrefix = "", beforeVault } = {}
) {
  const { owner } = ctx
  const manifest = { chainId: ctx.config.chainId, owner, contracts: {} }
  await deployOne(ctx, manifest, "identityRegistry", labelPrefix)
  await deployOne(ctx, manifest, "passportRegistry", labelPrefix)
  const { identityRegistry, passportRegistry } = manifest
  const [admin, passportIdentity] = await Promise.all([
    read(ctx, "identityRegistry", identityRegistry, "admin"),
    read(ctx, "passportRegistry", passportRegistry, "identityRegistry"),
  ])
  if (admin !== owner || passportIdentity !== identityRegistry)
    throw new Error("Deployed registry constructors differ")
  const receipt = await ownerTransaction(
    ctx,
    labelPrefix + "Link passport registry",
    {
      to: identityRegistry,
      data: calldata(ctx, "identityRegistry", "setPassportRegistry", [
        passportRegistry,
      ]),
    }
  )
  if (
    (await read(
      ctx,
      "identityRegistry",
      identityRegistry,
      "passportRegistry",
      [],
      receipt.blockNumber
    )) !== passportRegistry
  )
    throw new Error("Passport registry link was not observed")
  manifest.probe = summary(receipt)
  if (beforeVault) await beforeVault({ ctx, manifest })

  await deployOne(ctx, manifest, "vault", labelPrefix)
  const { vault } = manifest
  const fields = await Promise.all([
    read(ctx, "vault", vault, "owner"),
    read(ctx, "vault", vault, "passportRegistry"),
    read(ctx, "vault", vault, "supportedAsset"),
  ])
  if (fields.join() !== [owner, passportRegistry, zeroAddress].join())
    throw new Error("Deployed vault immutable values differ")
  return manifest
}
