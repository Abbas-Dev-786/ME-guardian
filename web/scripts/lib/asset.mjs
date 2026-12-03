import { getAddress, zeroAddress } from "viem"

const balanceAbi = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
]

// Block-level balances show the net state change across a block.
export async function assetBalance(client, asset, account, blockNumber) {
  const token = getAddress(asset)
  const holder = getAddress(account)
  if (typeof blockNumber !== "bigint" || blockNumber < 0n) {
    throw new Error("A non-negative block number is required")
  }
  if (token === zeroAddress) {
    return client.getBalance({ address: holder, blockNumber })
  }
  return client.readContract({
    address: token,
    abi: balanceAbi,
    functionName: "balanceOf",
    args: [holder],
    blockNumber,
  })
}
