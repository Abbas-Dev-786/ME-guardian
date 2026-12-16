import { randomBytes, randomUUID } from "node:crypto"
import {
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  recoverTypedDataAddress,
  stringToHex,
} from "viem"
import vaultAbi from "../../shared/abi/GuardianVault.json" with { type: "json" }
import {
  authorizeVaultAccess,
  requestedVault,
  requireOrigin,
} from "../vaults/access.mjs"
import { vendorRegistrationTypedData } from "../../shared/vendor-registration.mjs"

async function readBody(request, maxBytes) {
  if (!request.body) throw new Error("Missing request body")
  const reader = request.body.getReader()
  const chunks = []
  let length = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.byteLength
    if (length > maxBytes) {
      await reader.cancel()
      throw new Error("Request too large")
    }
    chunks.push(value)
  }
  const body = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(new TextDecoder().decode(body))
}

function result(value, status = 200) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store, private" },
  })
}

function approval(proof, challenge, deployment) {
  const data = encodeFunctionData({
    abi: vaultAbi,
    functionName: "approvePayee",
    args: [
      proof.payee_id,
      getAddress(proof.payout_address),
      proof.proof_digest,
      BigInt(challenge.payee_version),
      BigInt(challenge.deadline),
    ],
  })
  return {
    supplierId: proof.supplier_id,
    payeeId: proof.payee_id,
    vendorKey: getAddress(proof.vendor_key),
    payoutAddress: getAddress(proof.payout_address),
    vault: deployment.vault,
    chainId: deployment.chainId,
    proofDigest: proof.proof_digest,
    transaction: { to: deployment.vault, value: "0x0", data },
  }
}

// Supplier proofs for the signed-in wallet's own vaults. `env` carries the
// platform configuration (and the identity D1 binding as GUARDIAN_IDENTITY_DB);
// each request resolves its vault through the same on-chain access check as
// every other owner route.
export function createCloudflareVendorHandlers({
  db,
  config,
  env,
  client,
  requireCurrentVaultBuild,
  now = () => Date.now(),
}) {
  if (!db || !env || !client || !requireCurrentVaultBuild)
    throw new Error("Vendor service is not configured")

  async function access(request, vault = null) {
    requireOrigin(request, config, { write: true })
    return authorizeVaultAccess({
      request,
      state: { env },
      config,
      client,
      vault,
      clock: now,
    })
  }

  async function checkVault(acc) {
    if ((await client.getChainId()) !== config.chainId)
      throw new Error("Configured chain mismatch")
    const block = await client.getBlock({ blockTag: "latest" })
    if (block.number === null || !block.hash)
      throw new Error("Chain snapshot unavailable")
    const currentOwner = await client.readContract({
      address: acc.deployment.vault,
      abi: vaultAbi,
      functionName: "owner",
      blockNumber: block.number,
    })
    if (getAddress(currentOwner) !== acc.owner)
      throw new Error("Current vault owner required")
    // A factory vault is the audited build by construction. The legacy vault
    // is checked against its recorded manifest.
    if (acc.tenant.source === "legacy")
      await requireCurrentVaultBuild(
        client,
        env.GUARDIAN_DEPLOYMENT_JSON,
        acc.deployment.vault
      )
    return block
  }
  async function payeeAt(vault, payeeId, block) {
    return client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "approvedPayees",
      args: [payeeId],
      blockNumber: block.number,
    })
  }

  async function confirmBlock(block) {
    const canonical = await client.getBlock({ blockNumber: block.number })
    if (canonical.hash !== block.hash)
      throw new Error("Chain reorganized during review")
  }

  return {
    async challenge(request) {
      try {
        const body = await readBody(request, 2048)
        const acc = await access(request, requestedVault(request, body?.vault))
        const deployment = acc.deployment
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
        const block = await checkVault(acc)
        const payee = await payeeAt(deployment.vault, payeeId, block)
        if (payee[2])
          throw new Error(
            "Revoke the active payee before preparing a new proof"
          )
        await confirmBlock(block)
        const challengeId = randomUUID()
        const nonce = BigInt(`0x${randomBytes(32).toString("hex")}`)
        const deadline = BigInt(block.timestamp) + 900n
        const message = {
          vendorKey,
          payeeId,
          payoutAddress,
          vault: deployment.vault,
          chainId: BigInt(config.chainId),
          nonce,
          deadline,
          proofVersion: BigInt(payee[1]) + 1n,
        }
        const typedData = vendorRegistrationTypedData({
          chainId: config.chainId,
          vault: deployment.vault,
          message,
        })
        await db
          .prepare(
            `INSERT INTO vendor_proof_challenges
          (challenge_id,owner_address,vault_address,supplier_id,payee_id,vendor_key,payout_address,nonce,deadline,status,created_at,chain_id,payee_version)
          VALUES (?,?,?,?,?,?,?,?,?,'issued',?,?,?)`
          )
          .bind(
            challengeId,
            acc.owner.toLowerCase(),
            deployment.vault.toLowerCase(),
            supplierId,
            payeeId.toLowerCase(),
            vendorKey.toLowerCase(),
            payoutAddress.toLowerCase(),
            nonce.toString(),
            Number(deadline),
            now(),
            config.chainId,
            payee[1].toString()
          )
          .run()
        return result({
          challengeId,
          supplierId,
          payeeId,
          vendorKey,
          payoutAddress,
          vault: deployment.vault,
          chainId: config.chainId,
          deadline: deadline.toString(),
          typedData: JSON.parse(
            JSON.stringify(typedData, (_, value) =>
              typeof value === "bigint" ? value.toString() : value
            )
          ),
        })
      } catch (error) {
        const message =
          error instanceof Error &&
          /Supplier ID|vault deployed from the current contract|vault bytecode/.test(
            error.message
          )
            ? error.message
            : "Vendor challenge could not be prepared. Check the supplier and payout addresses."
        return result({ error: message }, 400)
      }
    },

    async proof(request) {
      try {
        const body = await readBody(request, 4096)
        if (
          typeof body?.challengeId !== "string" ||
          body.challengeId.length > 64
        )
          throw new Error("Challenge unavailable")
        const challenge = await db
          .prepare("SELECT * FROM vendor_proof_challenges WHERE challenge_id=?")
          .bind(body.challengeId)
          .first()
        if (!challenge) throw new Error("Challenge unavailable")
        // The challenge names its vault; access then proves this wallet owns it.
        const acc = await access(request, getAddress(challenge.vault_address))
        const deployment = acc.deployment
        if (
          challenge.owner_address !== acc.owner.toLowerCase() ||
          challenge.vault_address !== deployment.vault.toLowerCase() ||
          challenge.chain_id !== config.chainId ||
          challenge.payee_version === null
        )
          throw new Error("Challenge unavailable")
        const block = await checkVault(acc)
        if (BigInt(block.timestamp) >= BigInt(challenge.deadline))
          throw new Error("Challenge expired")
        const payee = await payeeAt(deployment.vault, challenge.payee_id, block)
        if (payee[2] || BigInt(payee[1]) !== BigInt(challenge.payee_version))
          throw new Error("Payee state changed")
        await confirmBlock(block)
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
          throw new Error("Vendor signature invalid")
        const recovered = await recoverTypedDataAddress({
          ...typedData,
          signature: vendorSignature,
        })
        if (getAddress(recovered) !== message.vendorKey)
          throw new Error("Vendor signature mismatch")
        if (message.vendorKey !== message.payoutAddress && !payoutSignature)
          throw new Error("Payout signature required")
        if (payoutSignature) {
          if (
            typeof payoutSignature !== "string" ||
            !/^0x[0-9a-f]{130}$/i.test(payoutSignature)
          )
            throw new Error("Payout signature invalid")
          const payoutRecovered = await recoverTypedDataAddress({
            ...typedData,
            signature: payoutSignature,
          })
          if (getAddress(payoutRecovered) !== message.payoutAddress)
            throw new Error("Payout signature mismatch")
        }
        const digest = hashTypedData(typedData).toLowerCase()
        // The conditional insert and state transition run as one D1 transaction.
        // Concurrent retries can only observe the one immutable proof for this challenge.
        await db.batch([
          db
            .prepare(
              `INSERT INTO vendor_registration_proofs
            (proof_digest,challenge_id,owner_address,supplier_id,payee_id,vendor_key,payout_address,vendor_signature,payout_signature,verified_at)
            SELECT ?,challenge_id,owner_address,supplier_id,payee_id,vendor_key,payout_address,?,?,?
            FROM vendor_proof_challenges WHERE challenge_id=? AND status='issued'
            ON CONFLICT DO NOTHING`
            )
            .bind(
              digest,
              vendorSignature,
              payoutSignature,
              now(),
              challenge.challenge_id
            ),
          db
            .prepare(
              `UPDATE vendor_proof_challenges SET status='verified'
            WHERE challenge_id=? AND status='issued' AND EXISTS
              (SELECT 1 FROM vendor_registration_proofs WHERE challenge_id=? AND proof_digest=?
                AND vendor_signature=? AND payout_signature IS ?)`
            )
            .bind(
              challenge.challenge_id,
              challenge.challenge_id,
              digest,
              vendorSignature,
              payoutSignature
            ),
        ])
        const stored = await db
          .prepare(
            `SELECT p.* FROM vendor_registration_proofs p
          JOIN vendor_proof_challenges c ON c.challenge_id=p.challenge_id
          WHERE p.challenge_id=? AND c.status='verified'`
          )
          .bind(challenge.challenge_id)
          .first()
        if (
          !stored ||
          stored.proof_digest !== digest ||
          stored.vendor_signature !== vendorSignature ||
          (stored.payout_signature || null) !== payoutSignature
        )
          throw new Error("Challenge already used with different signatures")
        return result(approval(stored, challenge, deployment))
      } catch {
        return result(
          {
            error:
              "Vendor proof could not be verified. Check the signed challenge and required payout-key signature.",
          },
          400
        )
      }
    },
  }
}
