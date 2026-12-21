import "server-only"
import { createHash } from "node:crypto"
import { getAddress, zeroAddress } from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import passportAbi from "@/shared/abi/AgentPassportRegistry.json" with { type: "json" }
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import { openOwnerState, ownerAgentId } from "@/server/owner-state.mjs"
import {
  AccessError,
  accessResponse,
  authorizeVaultAccess,
  createChainClient,
  requestedVault,
  requireOrigin,
} from "@/server/vaults/access.mjs"
import { agentForVault } from "@/server/vaults/agents.mjs"
import { nativeAssetSymbol } from "@/shared/native-asset.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request) {
  let db
  try {
    const defaultConfig = loadConfig()
    const state = await openOwnerState()
    db = state.db
    const arenaScope = new URL(request.url).searchParams.get("arena") === "1"
    const arenaManifest = arenaScope
      ? state.env.GUARDIAN_ARENA_DEPLOYMENT_JSON
      : null
    const arenaData = arenaManifest ? JSON.parse(arenaManifest) : null
    const config = arenaScope
      ? {
          ...defaultConfig,
          chainId: Number(state.env.GUARDIAN_ARENA_CHAIN_ID),
          confirmations: Number(arenaData?.confirmations || 1),
          rpcUrl: state.env.GUARDIAN_ARENA_RPC_URL,
        }
      : defaultConfig
    let session
    let deployment
    let client
    let tenant = null
    if (arenaScope) {
      // The arena keeps its own single-owner deployment.
      const cookie = request.headers
        .get("cookie")
        ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)
      if (
        !cookie ||
        request.headers.get("host") !== new URL(config.origin).host
      )
        return Response.json(
          { error: "Owner session required" },
          { status: 401, headers: { "Cache-Control": "no-store" } }
        )
      const tokenHash = createHash("sha256").update(cookie[1]).digest("hex")
      session = await db
        .prepare(
          "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
        )
        .get(tokenHash, Date.now())
      const expectedOwner = state.env.GUARDIAN_ARENA_OWNER
      if (
        !session ||
        !expectedOwner ||
        getAddress(session.address) !== getAddress(expectedOwner)
      )
        return Response.json(
          { error: "Owner session required" },
          { status: 401, headers: { "Cache-Control": "no-store" } }
        )
      deployment = deploymentFromEnvironment(arenaManifest, config.chainId)
      client = createChainClient(config)
      if ((await client.getChainId()) !== config.chainId)
        return Response.json(
          { error: "Configured chain mismatch" },
          { status: 503, headers: { "Cache-Control": "no-store" } }
        )
    } else {
      requireOrigin(request, config, { write: false })
      const access = await authorizeVaultAccess({
        request,
        state,
        config,
        vault: requestedVault(request),
      })
      session = { address: access.owner }
      deployment = access.deployment
      client = access.client
      tenant = access.tenant
    }
    const block = await client.getBlock({ blockTag: "latest" })
    if (block.number === null || !block.hash)
      throw new Error("Chain snapshot unavailable")
    const readVault = (functionName) =>
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName,
        blockNumber: block.number,
      })
    const [
      owner,
      asset,
      frozen,
      perTxCap,
      dailyCap,
      reviewThreshold,
      policyVersion,
    ] = await Promise.all([
      readVault("owner"),
      readVault("supportedAsset"),
      readVault("frozen"),
      readVault("perTxCap"),
      readVault("dailyCap"),
      readVault("reviewThreshold"),
      readVault("policyVersion"),
    ])
    if (getAddress(owner) !== getAddress(session.address))
      return Response.json(
        { error: "Current vault owner authorization required" },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      )
    const dayIndex = BigInt(block.timestamp) / 86400n
    const agentIdValue = arenaScope
      ? state.env.GUARDIAN_ARENA_AGENT_ID
      : await agentForVault(state.env.GUARDIAN_IDENTITY_DB, {
          chainId: config.chainId,
          vault: deployment.vault,
          source: tenant.source,
          legacyAgentId: await ownerAgentId(
            state,
            owner,
            state.env.GUARDIAN_AGENT_ID
          ),
        })
    const mandate =
      agentIdValue && /^\d+$/.test(agentIdValue)
        ? await client.readContract({
            address: deployment.passportRegistry,
            abi: passportAbi,
            functionName: "getMandate",
            args: [BigInt(agentIdValue)],
            blockNumber: block.number,
          })
        : null
    const balance =
      asset.toLowerCase() === zeroAddress.toLowerCase()
        ? await client.getBalance({
            address: deployment.vault,
            blockNumber: block.number,
          })
        : await client.readContract({
            address: getAddress(asset),
            abi: [
              {
                type: "function",
                name: "balanceOf",
                stateMutability: "view",
                inputs: [{ name: "account", type: "address" }],
                outputs: [{ type: "uint256" }],
              },
            ],
            functionName: "balanceOf",
            args: [deployment.vault],
            blockNumber: block.number,
          })
    let symbol = nativeAssetSymbol(config.chainId)
    let decimals = 18
    let allowance = null
    if (asset.toLowerCase() !== zeroAddress.toLowerCase()) {
      const tokenAbi = [
        {
          type: "function",
          name: "symbol",
          stateMutability: "view",
          inputs: [],
          outputs: [{ type: "string" }],
        },
        {
          type: "function",
          name: "decimals",
          stateMutability: "view",
          inputs: [],
          outputs: [{ type: "uint8" }],
        },
        {
          type: "function",
          name: "allowance",
          stateMutability: "view",
          inputs: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
          ],
          outputs: [{ type: "uint256" }],
        },
      ]
      ;[symbol, decimals, allowance] = await Promise.all([
        client.readContract({
          address: getAddress(asset),
          abi: tokenAbi,
          functionName: "symbol",
          blockNumber: block.number,
        }),
        client.readContract({
          address: getAddress(asset),
          abi: tokenAbi,
          functionName: "decimals",
          blockNumber: block.number,
        }),
        client.readContract({
          address: getAddress(asset),
          abi: tokenAbi,
          functionName: "allowance",
          args: [owner, deployment.vault],
          blockNumber: block.number,
        }),
      ])
    }
    const spent = await client.readContract({
      address: deployment.vault,
      abi: vaultAbi,
      functionName: "spent",
      args: [dayIndex],
      blockNumber: block.number,
    })
    const payeeId = new URL(request.url).searchParams.get("payeeId")
    let payee = null
    if (payeeId && /^0x[0-9a-f]{64}$/i.test(payeeId)) {
      const record = await client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "approvedPayees",
        args: [payeeId],
        blockNumber: block.number,
      })
      payee = {
        payeeId,
        payoutAddress: getAddress(record[0]),
        version: record[1].toString(),
        active: record[2],
        proofDigest: record[3],
      }
    }
    const heldHash = new URL(request.url).searchParams.get("heldHash")
    let heldPayment = null
    if (heldHash && /^0x[0-9a-f]{64}$/i.test(heldHash)) {
      const held = await client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "getHeldPayment",
        args: [heldHash],
        blockNumber: block.number,
      })
      if (Number(held[1]) !== 0)
        heldPayment = {
          requestHash: heldHash,
          intent: Object.fromEntries(
            [
              "agentId",
              "agentSigner",
              "asset",
              "payeeId",
              "payeeVersion",
              "proposedRecipient",
              "amount",
              "nonce",
              "deadline",
              "policyVersion",
              "purposeHash",
            ].map((key) => {
              const value = held[0][key]
              return [key, typeof value === "bigint" ? value.toString() : value]
            })
          ),
          status: [
            "none",
            "pending",
            "approved",
            "declined",
            "executed",
            "expired",
          ][Number(held[1])],
          heldAt: held[2].toString(),
        }
    }
    const heldRows = arenaScope
      ? []
      : (
          await db
            .prepare(
              `SELECT operation_id,status,tx_hash,settlement_tx_hash,request_hash,payload_json,intent_json,updated_at
               FROM payment_operations
               WHERE owner_address=? AND chain_id=? AND lower(vault_address)=lower(?)
                 AND status IN ('submitted','held','held-expired-unclosed')
               ORDER BY updated_at DESC LIMIT 20`
            )
            .all(owner.toLowerCase(), config.chainId, deployment.vault)
        ).results.map((row) => {
          let payload = null
          let intent = null
          try {
            payload = row.payload_json ? JSON.parse(row.payload_json) : null
            intent = row.intent_json ? JSON.parse(row.intent_json) : null
          } catch {}
          return {
            operationId: row.operation_id,
            status: row.status,
            transactionHash: row.tx_hash,
            settlementTransactionHash: row.settlement_tx_hash,
            requestHash: row.request_hash,
            invoiceReference: payload?.invoiceReference || "",
            purpose: payload?.purpose || "",
            amount: payload?.amount || "",
            recipient: payload?.proposedRecipient || "",
            deadline: intent?.deadline || "",
            updatedAt: row.updated_at,
          }
        })
    const finalBlock = await client.getBlock({ blockNumber: block.number })
    if (finalBlock.hash !== block.hash)
      return Response.json(
        { error: "Chain reorganized during vault read; refresh." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      )
    return Response.json(
      {
        chainId: config.chainId,
        vault: deployment.vault,
        owner: getAddress(owner),
        passportRegistry: deployment.passportRegistry,
        asset: getAddress(asset),
        assetSymbol: symbol,
        assetDecimals: Number(decimals),
        balance: balance.toString(),
        allowance: allowance?.toString() ?? null,
        perTxCap: perTxCap.toString(),
        dailyCap: dailyCap.toString(),
        reviewThreshold: reviewThreshold.toString(),
        spentToday: spent.toString(),
        dayIndex: dayIndex.toString(),
        resetsAtUtc: new Date((Number(dayIndex) + 1) * 86400000).toISOString(),
        frozen,
        policyVersion: policyVersion.toString(),
        mandate: mandate
          ? {
              agentId: agentIdValue,
              owner: getAddress(mandate.owner),
              vault: getAddress(mandate.vault),
              signer: getAddress(mandate.signer),
              expiresAt: mandate.expiresAt.toString(),
              revoked: mandate.revoked,
            }
          : null,
        payee,
        heldPayment,
        heldPayments: heldRows,
        source: {
          blockNumber: block.number.toString(),
          blockHash: block.hash,
          timestamp: block.timestamp.toString(),
        },
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    if (error instanceof AccessError) return accessResponse(error)
    return Response.json(
      { error: "Vault status unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  } finally {
    db?.close()
  }
}
