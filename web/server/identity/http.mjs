import { createHash, randomBytes } from "node:crypto"
import { createChallenges } from "./challenges.mjs"
import { lookupMeAssociation } from "./me-lookup.mjs"

const MAX_BODY_BYTES = 4096
const SESSION_TTL_MS = 30 * 60 * 1000

export function createIdentityHandlers(
  db,
  {
    origin,
    chainId,
    network,
    layer,
    sdkProvider,
    associationLookup,
    now = () => Date.now(),
  }
) {
  const challenges = createChallenges(db, { origin, chainId, now })
  db.exec(`
    CREATE TABLE IF NOT EXISTS owner_sessions (
      token_hash TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS identity_requests (
      requested_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS identity_observations (
      address TEXT NOT NULL,
      checked_at TEXT NOT NULL,
      evidence_digest TEXT NOT NULL,
      private_evidence TEXT NOT NULL
    );
  `)
  const sessionColumns = db.prepare("PRAGMA table_info(owner_sessions)").all()
  if (!sessionColumns.some((column) => column.name === "challenge_id")) {
    db.exec("ALTER TABLE owner_sessions ADD COLUMN challenge_id TEXT")
  }
  if (!sessionColumns.some((column) => column.name === "verified_at")) {
    db.exec("ALTER TABLE owner_sessions ADD COLUMN verified_at INTEGER")
  }
  const prune = db.prepare(
    "DELETE FROM identity_requests WHERE requested_at <= ?"
  )
  const count = db.prepare("SELECT COUNT(*) AS total FROM identity_requests")
  const record = db.prepare(
    "INSERT INTO identity_requests (requested_at) VALUES (?)"
  )
  const saveSession = db.prepare(
    "INSERT INTO owner_sessions (token_hash, address, expires_at, challenge_id, verified_at) VALUES (?, ?, ?, ?, ?)"
  )
  const findSession = db.prepare(
    "SELECT address FROM owner_sessions WHERE token_hash = ? AND expires_at > ?"
  )
  const saveObservation = db.prepare(
    "INSERT INTO identity_observations (address, checked_at, evidence_digest, private_evidence) VALUES (?, ?, ?, ?)"
  )

  async function body(request) {
    if (request.headers.get("origin") !== origin)
      throw new Error("Invalid origin")
    const timestamp = now()
    db.exec("BEGIN IMMEDIATE")
    try {
      prune.run(timestamp - 60_000)
      if (count.get().total >= 30) throw new Error("Rate limit exceeded")
      record.run(timestamp)
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
    if (!request.body) throw new Error("Missing request body")
    const reader = request.body.getReader()
    const parts = []
    let length = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_BODY_BYTES) {
        await reader.cancel()
        throw new Error("Request too large")
      }
      parts.push(value)
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"))
  }

  async function challenge(request) {
    try {
      const input = await body(request)
      const result = challenges.issueOwnerChallenge(input)
      return Response.json(result, { headers: { "Cache-Control": "no-store" } })
    } catch {
      return Response.json(
        { error: "Challenge request rejected" },
        { status: 400 }
      )
    }
  }

  async function session(request) {
    try {
      const input = await body(request)
      if (
        typeof input.challengeId !== "string" ||
        !/^0x[0-9a-fA-F]{130}$/.test(input.signature)
      ) {
        throw new Error("Invalid request")
      }
      const result = await challenges.verifyOwnerChallenge(input)
      const token = randomBytes(32).toString("base64url")
      const digest = createHash("sha256").update(token).digest("hex")
      saveSession.run(
        digest,
        result.address,
        now() + SESSION_TTL_MS,
        input.challengeId,
        result.verifiedAt
      )
      const secure = origin.startsWith("https:") ? "; Secure" : ""
      return Response.json(
        { address: result.address, verifiedAt: result.verifiedAt },
        {
          headers: {
            "Cache-Control": "no-store",
            "Set-Cookie": `guardian_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=1800${secure}`,
          },
        }
      )
    } catch {
      return Response.json(
        { error: "Wallet verification failed" },
        { status: 400 }
      )
    }
  }

  async function association(request) {
    try {
      await body(request)
      const cookies = (request.headers.get("cookie") || "")
        .split(";")
        .map((item) => item.trim())
        .filter((item) => item.startsWith("guardian_session="))
      if (cookies.length !== 1) throw new Error("Invalid session")
      const token = cookies[0].slice("guardian_session=".length)
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid session")
      const digest = createHash("sha256").update(token).digest("hex")
      const session = findSession.get(digest, now())
      if (
        !session ||
        (!sdkProvider && !associationLookup) ||
        !network ||
        !layer
      )
        throw new Error("Invalid session")
      const result = associationLookup
        ? await associationLookup({ address: session.address, network, layer })
        : await lookupMeAssociation({
            sdk: await sdkProvider(network),
            address: session.address,
            network,
            layer,
          })
      const { privateEvidence, ...publicResult } = result
      if (result.status === "associated") {
        saveObservation.run(
          session.address,
          result.checkedAt,
          result.evidenceDigest,
          JSON.stringify(privateEvidence)
        )
      }
      return Response.json(publicResult, {
        headers: { "Cache-Control": "no-store" },
      })
    } catch {
      return Response.json(
        { error: "Identity check unavailable" },
        { status: 400 }
      )
    }
  }

  return { challenge, session, association }
}
