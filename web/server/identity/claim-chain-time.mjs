export async function waitForClaimChainTime(
  client,
  checkedAt,
  initialBlock,
  {
    attempts = 30,
    wait = () => new Promise((resolve) => setTimeout(resolve, 1000)),
  } = {}
) {
  let block = initialBlock
  if (checkedAt > BigInt(block.timestamp) + 60n)
    throw new Error("Identity observation is too far ahead of chain time.")
  for (
    let attempt = 0;
    BigInt(block.timestamp) < checkedAt && attempt < attempts;
    attempt++
  ) {
    await wait()
    block = await client.getBlock({ blockTag: "latest" })
  }
  const chainNow = BigInt(block.timestamp)
  if (chainNow < checkedAt || chainNow - checkedAt > 300n)
    throw new Error(
      "Chain time has not caught up with the identity observation."
    )
  return block
}
