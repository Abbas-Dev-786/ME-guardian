import { erc20Abi, getAddress, zeroAddress } from "viem"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import { nativeAssetSymbol } from "../../shared/native-asset.mjs"
import { clientFor, credentialAccess, respond, run } from "./v1.mjs"

// GET /api/v1/agent/vault (scope: status). The credential's own vault as the
// chain shows it: balance, caps, today's spending and the active mandate. Every
// value is read at one block. Nothing here comes from the owner's records.

const DAY_SECONDS = 86_400n

// A getter an older vault build lacks reverts or returns no data. Only that is
// read as "absent"; a failed RPC call still fails the request.
function isMissingGetter(error) {
  return Boolean(
    error?.walk?.(
      (e) =>
        e?.name === "ContractFunctionZeroDataError" ||
        e?.name === "ContractFunctionRevertedError"
    )
  )
}

const iso = (seconds) => new Date(Number(seconds) * 1000).toISOString()

// `mandate` is the credential's active mandate from credentialAccess.
export async function readVaultSummary({ client, access, chainId }) {
  const vault = access.vault
  const block = await client.getBlock({ blockTag: "latest" })
  if (block.number === null) throw new Error("Chain snapshot unavailable")
  const blockNumber = block.number
  const day = BigInt(block.timestamp) / DAY_SECONDS
  const read = (functionName, args = []) =>
    client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName,
      args,
      blockNumber,
    })
  const [asset, frozen, perTxCap, dailyCap, spent, reviewThreshold] =
    await Promise.all([
      read("supportedAsset"),
      read("frozen"),
      read("perTxCap"),
      read("dailyCap"),
      read("spent", [day]),
      // Vault builds before the review threshold have no such getter.
      read("reviewThreshold").catch((error) => {
        if (isMissingGetter(error)) return null
        throw error
      }),
    ])
  let symbol = nativeAssetSymbol(chainId)
  let decimals = 18
  let balance
  if (getAddress(asset) === zeroAddress) {
    balance = await client.getBalance({ address: vault, blockNumber })
  } else {
    const token = getAddress(asset)
    const call = (functionName, args = []) =>
      client.readContract({
        address: token,
        abi: erc20Abi,
        functionName,
        args,
        blockNumber,
      })
    ;[balance, decimals, symbol] = await Promise.all([
      call("balanceOf", [vault]),
      call("decimals").then(Number),
      call("symbol").catch(() => "TOKEN"),
    ])
  }
  const mandate = access.mandate
  const status = frozen ? "frozen" : String(mandate.authorization).toLowerCase()
  return {
    vault,
    chainId,
    asset: { symbol, decimals },
    frozen,
    balance: balance.toString(),
    perPaymentCap: perTxCap.toString(),
    dailyCap: dailyCap.toString(),
    // Executed payments in the current UTC day. A held payment counts only
    // once the owner approves it and it is finalized.
    spentToday: spent.toString(),
    dailyResetsAt: iso((day + 1n) * DAY_SECONDS),
    reviewThreshold:
      reviewThreshold === null || reviewThreshold === 0n
        ? null
        : reviewThreshold.toString(),
    mandate: {
      mandateId: mandate.agentId,
      agentId: mandate.agentId,
      signer: getAddress(mandate.signer),
      expiresAt: iso(mandate.expiresAt),
      status,
    },
  }
}

export function vaultSummary(context) {
  return run(context, "status", async (credential) => {
    const client = clientFor(context.config, context.client)
    const access = await credentialAccess({
      env: context.env,
      config: context.config,
      credential,
      client,
    })
    return respond(
      await readVaultSummary({
        client,
        access,
        chainId: context.config.chainId,
      })
    )
  })
}
