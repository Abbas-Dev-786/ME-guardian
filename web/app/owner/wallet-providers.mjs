export function subscribeWalletProviders(browser, onProvider) {
  const announced = (event) => {
    const detail = event.detail
    if (
      typeof detail?.info?.uuid === "string" &&
      typeof detail.info.name === "string" &&
      typeof detail.provider?.request === "function"
    ) {
      onProvider({
        id: detail.info.uuid,
        name: detail.info.name.slice(0, 80),
        provider: detail.provider,
      })
    }
  }
  browser.addEventListener("eip6963:announceProvider", announced)
  browser.dispatchEvent(new Event("eip6963:requestProvider"))

  const injected = browser.ethereum
  const providers = injected?.providers || (injected ? [injected] : [])
  providers.forEach((provider, index) => {
    if (typeof provider?.request !== "function") return
    const name = provider.isCoinbaseWallet
      ? "Coinbase Wallet"
      : provider.isMetaMask
        ? "MetaMask"
        : "Browser wallet"
    onProvider({ id: `legacy-${index}`, name, provider })
  })
  return () =>
    browser.removeEventListener("eip6963:announceProvider", announced)
}

async function loadWalletNetwork() {
  const response = await fetch("/api/owner/challenges", { cache: "no-store" })
  if (!response.ok) return undefined
  return (await response.json()).walletNetwork
}

// Asks the wallet to move to the ME testnet. If the wallet does not know the
// chain yet, offers to add it with the public network details from the server.
// The block checkpoint check that follows still proves the wallet reached the
// intended network.
async function switchToChain(provider, chainId, getNetwork) {
  const hexId = `0x${BigInt(chainId).toString(16)}`
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: hexId }],
    })
    return
  } catch (error) {
    const unknownChain =
      error?.code === 4902 || error?.data?.originalError?.code === 4902
    if (!unknownChain) {
      if (error?.code === 4001) {
        throw new Error("Network switch was cancelled in the wallet.")
      }
      // Some wallets report an unknown chain with a generic code. Try adding it.
      if (error?.code !== -32603) return
    }
  }
  const network = await getNetwork()
  if (!network?.rpcUrl) return
  await provider.request({
    method: "wallet_addEthereumChain",
    params: [
      {
        chainId: hexId,
        chainName: network.chainName,
        rpcUrls: [network.rpcUrl],
        nativeCurrency: network.nativeCurrency,
      },
    ],
  })
}

export async function verifyWalletNetwork(
  provider,
  chainId,
  checkpoint,
  getNetwork = loadWalletNetwork
) {
  let currentChain = await provider.request({ method: "eth_chainId" })
  if (BigInt(currentChain) !== BigInt(chainId)) {
    try {
      await switchToChain(provider, chainId, getNetwork)
    } catch (error) {
      if (error?.code === 4001) {
        throw new Error(
          "Adding the ME testnet network was cancelled in the wallet."
        )
      }
      if (error instanceof Error && /cancelled/.test(error.message)) throw error
    }
    currentChain = await provider.request({ method: "eth_chainId" })
  }
  if (BigInt(currentChain) !== BigInt(chainId)) {
    throw new Error(
      `Your wallet is on chain ${BigInt(currentChain)}. Approve the switch to the ME testnet (chain ${BigInt(chainId)}) in your wallet, or add the network manually, then connect again.`
    )
  }
  const block = await provider.request({
    method: "eth_getBlockByNumber",
    params: [checkpoint.number, false],
  })
  if (
    !block?.hash ||
    block.hash.toLowerCase() !== checkpoint.hash.toLowerCase()
  ) {
    throw new Error(
      "The wallet network does not match the configured ME testnet RPC. Check the wallet's network settings."
    )
  }
}
