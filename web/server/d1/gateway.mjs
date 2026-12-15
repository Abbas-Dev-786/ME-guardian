import { createHash, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"

// Local D1 gateway. Exactly one process owns the local D1 state (separate
// processes sharing it fail with SQLITE_BUSY); every other local process
// reaches it through this loopback, token-protected endpoint. Each database
// has its own token, so a process holding only the jobs token cannot read the
// identity database.
const MAX_BODY_BYTES = 1_000_000
const MAX_STATEMENTS = 100
const MAX_SQL_CHARS = 100_000
const MAX_PARAMS = 100

function digest(value) {
  return createHash("sha256").update(String(value)).digest()
}

function authorized(expected, header) {
  const candidate = /^Bearer (.+)$/i.exec(header || "")?.[1]
  if (!expected || !candidate) return false
  return timingSafeEqual(digest(expected), digest(candidate))
}

function send(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    connection: "close",
  })
  response.end(body)
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error("Request too large")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

export function validateGatewayBody(body) {
  if (
    !body ||
    typeof body.batch !== "boolean" ||
    !Array.isArray(body.statements) ||
    body.statements.length < 1 ||
    body.statements.length > MAX_STATEMENTS ||
    (!body.batch && body.statements.length !== 1)
  )
    throw new Error("Invalid statements")
  for (const statement of body.statements) {
    if (
      typeof statement?.sql !== "string" ||
      statement.sql.length === 0 ||
      statement.sql.length > MAX_SQL_CHARS ||
      !Array.isArray(statement.params) ||
      statement.params.length > MAX_PARAMS ||
      !statement.params.every(
        (value) =>
          value === null ||
          typeof value === "string" ||
          (typeof value === "number" && Number.isFinite(value))
      )
    )
      throw new Error("Invalid statement")
  }
  return body
}

// Runs a validated request against a D1 binding and returns D1-shaped results.
export async function executeGatewayBody(db, body) {
  const { statements, batch } = validateGatewayBody(body)
  const prepared = statements.map(({ sql, params }) =>
    db.prepare(sql).bind(...params)
  )
  const results = batch ? await db.batch(prepared) : [await prepared[0].all()]
  return results.map((result) => ({
    results: result.results ?? [],
    meta: {
      changes: Number(result.meta?.changes ?? 0),
      last_row_id: Number(result.meta?.last_row_id ?? 0),
    },
  }))
}

// databases: { name: { db, token } }
export function startD1Gateway({ port = 0, databases }) {
  for (const [name, entry] of Object.entries(databases)) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(name) || !entry?.db)
      throw new Error("D1 gateway database configuration is invalid")
    if (typeof entry.token !== "string" || entry.token.length < 32)
      throw new Error(
        `D1 gateway token for ${name} must be at least 32 characters`
      )
  }
  const tokens = Object.values(databases).map((entry) => entry.token)
  if (new Set(tokens).size !== tokens.length)
    throw new Error("D1 gateway databases need distinct tokens")
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 5000, maxHeaderSize: 8192 },
    async (request, response) => {
      const remote = request.socket.remoteAddress
      if (
        remote !== "127.0.0.1" &&
        remote !== "::1" &&
        remote !== "::ffff:127.0.0.1"
      )
        return send(response, 403, { error: "Loopback access only" })
      const match = /^\/([a-z][a-z0-9-]{0,30})\/query$/.exec(request.url || "")
      const entry =
        match && Object.hasOwn(databases, match[1]) ? databases[match[1]] : null
      if (request.method !== "POST" || !entry)
        return send(response, 404, { error: "Not found" })
      if (!authorized(entry.token, request.headers.authorization))
        return send(response, 401, { error: "Unauthorized" })
      let body
      try {
        body = await readBody(request)
        validateGatewayBody(body)
      } catch {
        return send(response, 400, { error: "Invalid request" })
      }
      try {
        return send(response, 200, {
          results: await executeGatewayBody(entry.db, body),
        })
      } catch (error) {
        return send(response, 409, {
          error: String(error?.message || "Statement failed").slice(0, 300),
        })
      }
    }
  )
  server.listen(port, "127.0.0.1")
  return server
}
