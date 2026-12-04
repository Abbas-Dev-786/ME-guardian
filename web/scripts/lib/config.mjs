export function loadConfig(env = process.env) {
  const profile = env.GUARDIAN_PROFILE
  if (profile !== "local" && profile !== "live-me") {
    throw new Error("GUARDIAN_PROFILE must be local or live-me")
  }
  const chainId = Number(env.EXPECTED_EVM_CHAIN_ID)
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error("EXPECTED_EVM_CHAIN_ID must be a positive integer")
  }
  const confirmations = Number(env.CONFIRMATIONS)
  if (!Number.isSafeInteger(confirmations) || confirmations <= 0) {
    throw new Error("CONFIRMATIONS must be a positive integer")
  }
  const rpc = new URL(env.EVM_RPC_URL)
  if (!["http:", "https:"].includes(rpc.protocol)) {
    throw new Error("EVM_RPC_URL must use HTTP or HTTPS")
  }
  const origin = new URL(env.GUARDIAN_ORIGIN)
  if (origin.origin !== env.GUARDIAN_ORIGIN) {
    throw new Error("GUARDIAN_ORIGIN must be an origin without a path")
  }
  if (!env.ME_ID_NETWORK || !env.ME_ID_LAYER) {
    throw new Error("ME_ID_NETWORK and ME_ID_LAYER are required")
  }
  return {
    profile,
    chainId,
    confirmations,
    rpcUrl: rpc.href,
    origin: origin.origin,
    identityNetwork: env.ME_ID_NETWORK,
    identityLayer: env.ME_ID_LAYER,
  }
}

export async function checkChain(config, fetchImpl = fetch) {
  const response = await fetchImpl(config.rpcUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_chainId",
      params: [],
    }),
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error("RPC request failed")
  const result = await response.json()
  if (
    typeof result.result !== "string" ||
    !/^0x[0-9a-f]+$/i.test(result.result)
  ) {
    throw new Error("RPC returned an invalid chain ID")
  }
  if (BigInt(result.result) !== BigInt(config.chainId)) {
    throw new Error("RPC chain ID does not match EXPECTED_EVM_CHAIN_ID")
  }
}
