import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { encodeDeployData, getAddress, keccak256, zeroAddress } from "viem"

async function rpc(config, method, params, fetchImpl) {
  const response = await fetchImpl(config.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error("RPC request failed")
  const body = await response.json()
  if (body.error || body.result === undefined || body.result === null) {
    throw new Error("RPC returned no result")
  }
  return body.result
}

function blockFields(block) {
  if (
    !/^0x[0-9a-f]+$/i.test(block?.number) ||
    !/^0x[0-9a-f]{64}$/i.test(block?.hash)
  )
    throw new Error("RPC returned an invalid block")
  return { number: BigInt(block.number).toString(), hash: block.hash }
}

export async function probeChain(config, address, options = {}) {
  const fetchImpl = options.fetchImpl || fetch
  const wait =
    options.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const attempts = options.attempts ?? 20
  const owner = getAddress(address)
  const chain = await rpc(config, "eth_chainId", [], fetchImpl)
  if (
    typeof chain !== "string" ||
    !/^0x[0-9a-f]+$/i.test(chain) ||
    BigInt(chain) !== BigInt(config.chainId)
  ) {
    throw new Error("RPC chain ID mismatch")
  }
  const genesis = blockFields(
    await rpc(config, "eth_getBlockByNumber", ["0x0", false], fetchImpl)
  )
  const first = blockFields(
    await rpc(config, "eth_getBlockByNumber", ["latest", false], fetchImpl)
  )
  let latest = first
  for (
    let attempt = 0;
    attempt < attempts && BigInt(latest.number) <= BigInt(first.number);
    attempt++
  ) {
    await wait(1000)
    latest = blockFields(
      await rpc(config, "eth_getBlockByNumber", ["latest", false], fetchImpl)
    )
  }
  if (BigInt(latest.number) <= BigInt(first.number))
    throw new Error("RPC block height did not advance")
  const balance = await rpc(
    config,
    "eth_getBalance",
    [owner, "latest"],
    fetchImpl
  )
  if (typeof balance !== "string" || !/^0x[0-9a-f]+$/i.test(balance))
    throw new Error("Invalid EVM balance")
  const endpoint = new URL(config.rpcUrl)
  endpoint.username = ""
  endpoint.password = ""
  endpoint.search = ""
  endpoint.hash = ""
  return {
    chainId: config.chainId,
    endpoint: endpoint.toString(),
    genesis,
    first,
    latest,
    owner,
    ownerNativeBalanceBaseUnits: BigInt(balance).toString(),
    observedAtUtc: new Date().toISOString(),
  }
}

export function runtimeMatches(artifact, actual) {
  const expected = artifact.deployedBytecode?.object
  if (
    typeof expected !== "string" ||
    typeof actual !== "string" ||
    !/^0x[0-9a-f]*$/i.test(actual) ||
    expected.length !== actual.length
  )
    return false
  const template = expected.slice(2).toLowerCase().split("")
  const runtime = actual.slice(2).toLowerCase().split("")
  const references = Object.values(
    artifact.deployedBytecode.immutableReferences || {}
  ).flat()
  for (const reference of references) {
    if (
      !Number.isInteger(reference.start) ||
      !Number.isInteger(reference.length) ||
      reference.start < 0 ||
      reference.length <= 0 ||
      (reference.start + reference.length) * 2 > template.length
    ) {
      throw new Error("Invalid immutable references")
    }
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

// Read-only creation probes establish opcode compatibility. They do not deploy.
export async function probeContractCreation(config, owner, fetchImpl = fetch) {
  const account = getAddress(owner)
  const names = [
    "IdentityAttestationRegistry",
    "AgentPassportRegistry",
    "GuardianVault",
  ]
  const argumentsByName = {
    IdentityAttestationRegistry: [account],
    AgentPassportRegistry: [account],
    GuardianVault: [account, account, zeroAddress],
  }
  const results = []
  for (const name of names) {
    const artifact = JSON.parse(
      await readFile(
        resolve("contracts/out", `${name}.sol`, `${name}.json`),
        "utf8"
      )
    )
    const data = encodeDeployData({
      abi: artifact.abi,
      bytecode: artifact.bytecode.object,
      args: argumentsByName[name],
    })
    const runtime = await rpc(
      config,
      "eth_call",
      [{ from: account, data, gas: "0x989680" }, "latest"],
      fetchImpl
    )
    if (!runtimeMatches(artifact, runtime))
      throw new Error(`${name} simulated runtime mismatch`)
    results.push({
      contract: name,
      runtimeBytes: (runtime.length - 2) / 2,
      simulatedRuntimeHash: keccak256(runtime),
      immutableFieldsExcludedFromComparison: true,
    })
  }
  return results
}
