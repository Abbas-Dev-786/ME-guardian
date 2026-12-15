import "server-only"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { usesD1 } from "@/server/runtime-env.mjs"
import {
  createPublicClient,
  getAddress,
  http,
  keccak256,
  stringToHex,
} from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import { requireCurrentVaultBuild } from "@/server/verification/vault-build.mjs"
import { vendorRegistrationTypedData } from "@/shared/vendor-registration.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function openState(root) {
  const path =
    process.env.GUARDIAN_STATE_PATH ||
    resolve(root, ".guardian", "identity.sqlite")
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE IF NOT EXISTS vendor_proof_challenges (
    challenge_id TEXT PRIMARY KEY, owner_address TEXT NOT NULL, vault_address TEXT NOT NULL,
    supplier_id TEXT NOT NULL, payee_id TEXT NOT NULL, vendor_key TEXT NOT NULL,
    payout_address TEXT NOT NULL, nonce TEXT NOT NULL, deadline INTEGER NOT NULL,
    status TEXT NOT NULL, created_at INTEGER NOT NULL
  )`)
  const columns = db.prepare("PRAGMA table_info(vendor_proof_challenges)").all()
  if (!columns.some((column) => column.name === "chain_id"))
    db.exec("ALTER TABLE vendor_proof_challenges ADD COLUMN chain_id INTEGER")
  if (!columns.some((column) => column.name === "payee_version"))
    db.exec("ALTER TABLE vendor_proof_challenges ADD COLUMN payee_version TEXT")
  return db
}

async function readBody(request) {
  if (!request.body) throw new Error("Missing request body")
  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > 2048) {
      await reader.cancel()
      throw new Error("Request too large")
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

export async function POST(request) {
  if (usesD1()) {
    try {
      const { cloudflareVendorHandlers } =
        await import("@/server/vendor/cloudflare-route.mjs")
      return await (await cloudflareVendorHandlers()).challenge(request)
    } catch {
      return Response.json(
        { error: "Vendor service unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      )
    }
  }
  let db
  try {
    const config = loadConfig()
    if (
      request.headers.get("origin") !== config.origin ||
      request.headers.get("host") !== new URL(config.origin).host
    )
      return Response.json(
        { error: "Origin rejected" },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      )
    const cwd = process.cwd()
    const root = basename(cwd).toLowerCase() === "web" ? dirname(cwd) : cwd
    db = openState(root)
    const cookie = request.headers
      .get("cookie")
      ?.match(/(?:^|;\s*)guardian_session=([\w-]{43})(?:;|$)/)
    const session =
      cookie &&
      db
        .prepare(
          "SELECT address FROM owner_sessions WHERE token_hash=? AND expires_at>?"
        )
        .get(createHash("sha256").update(cookie[1]).digest("hex"), Date.now())
    if (
      !session ||
      !process.env.GUARDIAN_EXPECTED_OWNER ||
      getAddress(session.address) !==
        getAddress(process.env.GUARDIAN_EXPECTED_OWNER)
    )
      return Response.json(
        { error: "Owner session required" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      )
    const body = await readBody(request)
    const supplierId =
      typeof body?.supplierId === "string"
        ? body.supplierId.trim().toLowerCase()
        : ""
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(supplierId))
      throw new Error(
        "Supplier ID must use 1-64 lowercase letters, digits, underscores or hyphens"
      )
    const vendorKey = getAddress(body.vendorKey)
    const payoutAddress = getAddress(body.payoutAddress)
    const payeeId = keccak256(stringToHex(supplierId))
    const manifest =
      process.env.GUARDIAN_DEPLOYMENT_JSON ||
      (await import("node:fs/promises").then(({ readFile }) =>
        readFile(join(root, "deployments", `${config.profile}.json`), "utf8")
      ))
    const deployment = deploymentFromEnvironment(manifest, config.chainId)
    const client = createPublicClient({
      transport: http(config.rpcUrl, {
        fetchOptions: {
          headers: {
            accept: "application/json",
            "user-agent": "Mozilla/5.0 GuardianVerifier/1.0",
          },
        },
        timeout: 15000,
        retryCount: 1,
      }),
    })
    if (
      (await client.getChainId()) !== config.chainId ||
      getAddress(
        await client.readContract({
          address: deployment.vault,
          abi: vaultAbi,
          functionName: "owner",
        })
      ) !== getAddress(session.address)
    )
      throw new Error("Configured chain or current vault owner mismatch")
    await requireCurrentVaultBuild(client, manifest, deployment.vault)
    const block = await client.getBlock({ blockTag: "latest" })
    const payee = await client.readContract({
      address: deployment.vault,
      abi: vaultAbi,
      functionName: "approvedPayees",
      args: [payeeId],
      blockNumber: block.number,
    })
    if (payee[2])
      throw new Error("Revoke the active payee before preparing a new proof")
    const challengeId = randomUUID()
    const nonce = BigInt(`0x${randomBytes(32).toString("hex")}`)
    const deadline = BigInt(block.timestamp) + 900n
    const proofVersion = BigInt(payee[1]) + 1n
    const message = {
      vendorKey,
      payeeId,
      payoutAddress,
      vault: deployment.vault,
      chainId: BigInt(config.chainId),
      nonce,
      deadline,
      proofVersion,
    }
    const typedData = vendorRegistrationTypedData({
      chainId: config.chainId,
      vault: deployment.vault,
      message,
    })
    db.prepare(
      "INSERT INTO vendor_proof_challenges (challenge_id,owner_address,vault_address,supplier_id,payee_id,vendor_key,payout_address,nonce,deadline,status,created_at,chain_id,payee_version) VALUES (?,?,?,?,?,?,?,?,?,'issued',?,?,?)"
    ).run(
      challengeId,
      getAddress(session.address).toLowerCase(),
      deployment.vault.toLowerCase(),
      supplierId,
      payeeId.toLowerCase(),
      vendorKey.toLowerCase(),
      payoutAddress.toLowerCase(),
      nonce.toString(),
      Number(deadline),
      Date.now(),
      config.chainId,
      payee[1].toString()
    )
    const safeTypedData = JSON.parse(
      JSON.stringify(typedData, (_, value) =>
        typeof value === "bigint" ? value.toString() : value
      )
    )
    return Response.json(
      {
        challengeId,
        supplierId,
        payeeId,
        vendorKey,
        payoutAddress,
        vault: deployment.vault,
        chainId: config.chainId,
        deadline: deadline.toString(),
        typedData: safeTypedData,
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch (error) {
    return Response.json(
      {
        error:
          error instanceof Error &&
          /Supplier ID|vault deployed from the current contract|vault bytecode/.test(
            error.message
          )
            ? error.message
            : "Vendor challenge could not be prepared. Check the supplier and payout addresses.",
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    )
  } finally {
    db?.close()
  }
}
