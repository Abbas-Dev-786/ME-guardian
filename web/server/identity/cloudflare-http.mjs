import { createHash, randomBytes } from "node:crypto"
import { getAddress } from "viem"
import { createCloudflareChallengeStore } from "./cloudflare-challenge-store.mjs"
import { createCloudflareChallenges } from "./cloudflare-challenges.mjs"
import {
  consumeBudget,
  consumeMeLookup,
  consumeWalletBudget,
} from "./lookup-budget.mjs"
import { clientBudgetKey } from "../client-key.mjs"

export function createCloudflareIdentityHandlers(
  db,
  { origin, chainId, network, layer, associationLookup, now = () => Date.now() }
) {
  const challenges = createCloudflareChallenges(
    createCloudflareChallengeStore(db),
    { origin, chainId, now }
  )
  // `global` applies the platform-wide bucket. Signing in (`session`) skips
  // it, so a flood of challenge requests cannot lock everyone out; every
  // request is first limited per client network.
  async function body(request, wallet, { global = true } = {}) {
    if (request.headers.get("origin") !== origin)
      throw new Error("Invalid origin")
    if (
      !(await consumeBudget(
        db,
        clientBudgetKey(request, "identity-ip"),
        now(),
        20
      ))
    )
      throw new Error("Rate limited")
    if (wallet && !(await consumeMeLookup(db, wallet, now())))
      throw new Error("Rate limited")
    const timestamp = now()
    if (!global) return readBody(request)
    await db
      .prepare("DELETE FROM identity_requests WHERE requested_at <= ?")
      .bind(timestamp - 60_000)
      .run()
    const result = await db
      .prepare(
        "INSERT INTO identity_requests (requested_at) SELECT ? WHERE (SELECT COUNT(*) FROM identity_requests WHERE requested_at > ?) < 120"
      )
      .bind(timestamp, timestamp - 60_000)
      .run()
    if (result.meta.changes !== 1) throw new Error("Rate limited")
    return readBody(request)
  }
  async function readBody(request) {
    if (!request.body) throw new Error("Missing request body")
    const reader = request.body.getReader()
    const parts = []
    let length = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > 4096) {
        await reader.cancel()
        throw new Error("Request too large")
      }
      parts.push(value)
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"))
  }
  async function challengeBody(request) {
    const input = await body(request)
    if (!(await consumeWalletBudget(db, getAddress(input.address), now())))
      throw new Error("Rate limited")
    return input
  }
  return {
    async challenge(request) {
      try {
        return Response.json(
          await challenges.issueOwnerChallenge(await challengeBody(request)),
          { headers: { "Cache-Control": "no-store" } }
        )
      } catch {
        return Response.json(
          { error: "Challenge request rejected" },
          { status: 400 }
        )
      }
    },
    async session(request) {
      try {
        const input = await body(request, null, { global: false })
        if (
          typeof input.challengeId !== "string" ||
          !/^0x[0-9a-fA-F]{130}$/.test(input.signature)
        )
          throw new Error("Invalid request")
        const result = await challenges.verifyOwnerChallenge(input)
        const token = randomBytes(32).toString("base64url")
        const digest = createHash("sha256").update(token).digest("hex")
        await db
          .prepare(
            "INSERT INTO owner_sessions (token_hash, address, expires_at, challenge_id, verified_at) VALUES (?, ?, ?, ?, ?)"
          )
          .bind(
            digest,
            result.address,
            now() + 1800000,
            input.challengeId,
            result.verifiedAt
          )
          .run()
        const secure = origin.startsWith("https:") ? "; Secure" : ""
        return Response.json(result, {
          headers: {
            "Cache-Control": "no-store",
            "Set-Cookie": `guardian_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=1800${secure}`,
          },
        })
      } catch {
        return Response.json(
          { error: "Wallet verification failed" },
          { status: 400 }
        )
      }
    },
    async association(request) {
      try {
        const cookies = (request.headers.get("cookie") || "")
          .split(";")
          .map((v) => v.trim())
          .filter((v) => v.startsWith("guardian_session="))
        if (cookies.length !== 1) throw new Error("Invalid session")
        const token = cookies[0].slice("guardian_session=".length)
        if (!/^[A-Za-z0-9_-]{43}$/.test(token))
          throw new Error("Invalid session")
        const digest = createHash("sha256").update(token).digest("hex")
        const session = await db
          .prepare(
            "SELECT address FROM owner_sessions WHERE token_hash = ? AND expires_at > ?"
          )
          .bind(digest, now())
          .first()
        if (!session || !associationLookup || !network || !layer)
          throw new Error("Invalid session")
        await body(request, session.address)
        const result = await associationLookup({
          address: session.address,
          network,
          layer,
        })
        const { privateEvidence, ...publicResult } = result
        if (result.status === "associated")
          await db
            .prepare(
              "INSERT INTO identity_observations (address, checked_at, evidence_digest, private_evidence) VALUES (?, ?, ?, ?)"
            )
            .bind(
              session.address,
              result.checkedAt,
              result.evidenceDigest,
              JSON.stringify(privateEvidence)
            )
            .run()
        return Response.json(publicResult, {
          headers: { "Cache-Control": "no-store" },
        })
      } catch {
        return Response.json(
          { error: "Identity check unavailable" },
          { status: 400 }
        )
      }
    },
  }
}
