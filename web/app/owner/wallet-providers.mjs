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

export async function verifyWalletNetwork(provider, chainId, checkpoint) {
  const currentChain = await provider.request({ method: "eth_chainId" })
  if (BigInt(currentChain) !== BigInt(chainId)) {
    throw new Error(
      `Your wallet is on chain ${BigInt(currentChain)}. Select the ME testnet network using the DevRel RPC, then connect again.`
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
