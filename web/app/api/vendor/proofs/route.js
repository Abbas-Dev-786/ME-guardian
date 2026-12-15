import "server-only"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { usesD1 } from "@/server/runtime-env.mjs"
import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  http,
  recoverTypedDataAddress,
} from "viem"
import { loadConfig } from "@/scripts/lib/config.mjs"
import vaultAbi from "@/shared/abi/GuardianVault.json" with { type: "json" }
import { deploymentFromEnvironment } from "@/server/verification/deployment.mjs"
import { requireCurrentVaultBuild } from "@/server/verification/vault-build.mjs"
import { vendorRegistrationTypedData } from "@/shared/vendor-registration.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

async function readBody(request) {
  if (!request.body) throw new Error("Missing request body")
  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > 4096) {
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
      return await (await cloudflareVendorHandlers()).proof(request)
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
    const statePath =
      process.env.GUARDIAN_STATE_PATH ||
      resolve(root, ".guardian", "identity.sqlite")
    mkdirSync(dirname(statePath), { recursive: true })
    db = new DatabaseSync(statePath)
    db.exec(`CREATE TABLE IF NOT EXISTS vendor_proof_challenges (
      challenge_id TEXT PRIMARY KEY, owner_address TEXT NOT NULL, vault_address TEXT NOT NULL,
      supplier_id TEXT NOT NULL, payee_id TEXT NOT NULL, vendor_key TEXT NOT NULL,
      payout_address TEXT NOT NULL, nonce TEXT NOT NULL, deadline INTEGER NOT NULL,
      status TEXT NOT NULL, created_at INTEGER NOT NULL
    )`)
    db.exec(`CREATE TABLE IF NOT EXISTS vendor_registration_proofs (
      proof_digest TEXT PRIMARY KEY, challenge_id TEXT NOT NULL UNIQUE, owner_address TEXT NOT NULL,
      supplier_id TEXT NOT NULL, payee_id TEXT NOT NULL, vendor_key TEXT NOT NULL,
      payout_address TEXT NOT NULL, vendor_signature TEXT NOT NULL, payout_signature TEXT,
      verified_at INTEGER NOT NULL
    )`)
    const columns = db
      .prepare("PRAGMA table_info(vendor_proof_challenges)")
      .all()
    if (!columns.some((column) => column.name === "chain_id"))
      db.exec("ALTER TABLE vendor_proof_challenges ADD COLUMN chain_id INTEGER")
    if (!columns.some((column) => column.name === "payee_version"))
      db.exec(
        "ALTER TABLE vendor_proof_challenges ADD COLUMN payee_version TEXT"
      )
    const body = await readBody(request)
    if (typeof body?.challengeId !== "string" || body.challengeId.length > 64)
      throw new Error("Challenge unavailable")
    const challenge = db
      .prepare("SELECT * FROM vendor_proof_challenges WHERE challenge_id=?")
      .get(body.challengeId)
    if (!challenge)
      throw new Error("Challenge is expired, used, or unavailable")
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
      getAddress(session.address).toLowerCase() !== challenge.owner_address ||
      getAddress(session.address) !==
        getAddress(process.env.GUARDIAN_EXPECTED_OWNER)
    )
      throw new Error("Owner session required")
    const manifest =
      process.env.GUARDIAN_DEPLOYMENT_JSON ||
      (await import("node:fs/promises").then(({ readFile }) =>
        readFile(join(root, "deployments", `${config.profile}.json`), "utf8")
      ))
    const deployment = deploymentFromEnvironment(manifest, config.chainId)
    if (challenge.vault_address !== deployment.vault.toLowerCase())
      throw new Error("Challenge deployment mismatch")
    if (
      challenge.chain_id !== config.chainId ||
      challenge.payee_version === null
    )
      throw new Error("Challenge needs to be renewed")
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
    if ((await client.getChainId()) !== config.chainId)
      throw new Error("Chain mismatch")
    await requireCurrentVaultBuild(client, manifest, deployment.vault)
    const block = await client.getBlock({ blockTag: "latest" })
    if (BigInt(block.timestamp) >= BigInt(challenge.deadline))
      throw new Error("Challenge expired")
    const [currentOwner, payee] = await Promise.all([
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "owner",
        blockNumber: block.number,
      }),
      client.readContract({
        address: deployment.vault,
        abi: vaultAbi,
        functionName: "approvedPayees",
        args: [challenge.payee_id],
        blockNumber: block.number,
      }),
    ])
    if (
      getAddress(currentOwner).toLowerCase() !== challenge.owner_address ||
      payee[2] ||
      BigInt(payee[1]) !== BigInt(challenge.payee_version)
    )
      throw new Error("Payee state changed; prepare a new challenge")
    if (challenge.status === "verified") {
      const previous = db
        .prepare(
          "SELECT * FROM vendor_registration_proofs WHERE challenge_id=?"
        )
        .get(challenge.challenge_id)
      if (
        !previous ||
        previous.vendor_signature !== body.vendorSignature ||
        (previous.payout_signature || null) !== (body.payoutSignature || null)
      )
        throw new Error("Challenge was already used with different signatures")
      const data = encodeFunctionData({
        abi: vaultAbi,
        functionName: "approvePayee",
        args: [
          previous.payee_id,
          getAddress(previous.payout_address),
          previous.proof_digest,
          BigInt(challenge.payee_version),
          BigInt(challenge.deadline),
        ],
      })
      return Response.json(
        {
          supplierId: previous.supplier_id,
          payeeId: previous.payee_id,
          vendorKey: getAddress(previous.vendor_key),
          payoutAddress: getAddress(previous.payout_address),
          vault: deployment.vault,
          chainId: config.chainId,
          proofDigest: previous.proof_digest,
          transaction: { to: deployment.vault, value: "0x0", data },
        },
        { headers: { "Cache-Control": "no-store, private" } }
      )
    }
    if (challenge.status !== "issued")
      throw new Error("Challenge is unavailable")
    const message = {
      vendorKey: getAddress(challenge.vendor_key),
      payeeId: challenge.payee_id,
      payoutAddress: getAddress(challenge.payout_address),
      vault: deployment.vault,
      chainId: BigInt(config.chainId),
      nonce: BigInt(challenge.nonce),
      deadline: BigInt(challenge.deadline),
      proofVersion: BigInt(challenge.payee_version) + 1n,
    }
    const typedData = vendorRegistrationTypedData({
      chainId: config.chainId,
      vault: deployment.vault,
      message,
    })
    const vendorSignature = body.vendorSignature
    const payoutSignature = body.payoutSignature || null
    if (
      typeof vendorSignature !== "string" ||
      !/^0x[0-9a-f]{130}$/i.test(vendorSignature)
    )
      throw new Error("Vendor signature is invalid")
    const vendorRecovered = await recoverTypedDataAddress({
      ...typedData,
      signature: vendorSignature,
    })
    if (getAddress(vendorRecovered) !== getAddress(challenge.vendor_key))
      throw new Error("Vendor key did not sign this destination")
    if (
      getAddress(challenge.vendor_key) !== getAddress(challenge.payout_address)
    ) {
      if (
        typeof payoutSignature !== "string" ||
        !/^0x[0-9a-f]{130}$/i.test(payoutSignature)
      )
        throw new Error("A separate payout-key signature is required")
      const payoutRecovered = await recoverTypedDataAddress({
        ...typedData,
        signature: payoutSignature,
      })
      if (getAddress(payoutRecovered) !== getAddress(challenge.payout_address))
        throw new Error("Payout key did not sign this destination")
    } else if (payoutSignature) {
      if (!/^0x[0-9a-f]{130}$/i.test(payoutSignature))
        throw new Error("Payout signature is malformed")
      const payoutRecovered = await recoverTypedDataAddress({
        ...typedData,
        signature: payoutSignature,
      })
      if (getAddress(payoutRecovered) !== getAddress(challenge.payout_address))
        throw new Error("Payout signature is invalid")
    }
    const proofDigest = hashTypedData(typedData)
    db.exec("BEGIN IMMEDIATE")
    try {
      const used = db
        .prepare(
          "UPDATE vendor_proof_challenges SET status='verified' WHERE challenge_id=? AND status='issued'"
        )
        .run(challenge.challenge_id)
      if (Number(used.changes) !== 1) throw new Error("Challenge already used")
      db.prepare(
        "INSERT INTO vendor_registration_proofs VALUES (?,?,?,?,?,?,?,?,?,?)"
      ).run(
        proofDigest.toLowerCase(),
        challenge.challenge_id,
        challenge.owner_address,
        challenge.supplier_id,
        challenge.payee_id,
        challenge.vendor_key,
        challenge.payout_address,
        vendorSignature,
        payoutSignature,
        Date.now()
      )
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
    const data = encodeFunctionData({
      abi: vaultAbi,
      functionName: "approvePayee",
      args: [
        challenge.payee_id,
        getAddress(challenge.payout_address),
        proofDigest,
        BigInt(challenge.payee_version),
        BigInt(challenge.deadline),
      ],
    })
    return Response.json(
      {
        supplierId: challenge.supplier_id,
        payeeId: challenge.payee_id,
        vendorKey: getAddress(challenge.vendor_key),
        payoutAddress: getAddress(challenge.payout_address),
        vault: deployment.vault,
        chainId: config.chainId,
        proofDigest,
        transaction: { to: deployment.vault, value: "0x0", data },
      },
      { headers: { "Cache-Control": "no-store, private" } }
    )
  } catch {
    return Response.json(
      {
        error:
          "Vendor proof could not be verified. Check the signed challenge and required payout-key signature.",
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    )
  } finally {
    db?.close()
  }
}
