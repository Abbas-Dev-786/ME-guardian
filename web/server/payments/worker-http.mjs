import { timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"

function equalSecret(expected, candidate) {
  if (!expected || !candidate) return false
  const left = Buffer.from(expected)
  const right = Buffer.from(candidate)
  return left.length === right.length && timingSafeEqual(left, right)
}

async function readJson(request, maxBytes = 8192) {
  const declared = Number(request.headers["content-length"] || 0)
  if (declared > maxBytes) throw new Error("Request too large")
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) throw new Error("Request too large")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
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

export function startWorker({
  role,
  port,
  token,
  handler,
  maxBodyBytes = 8192,
}) {
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    !token ||
    token.length < 32
  )
    throw new Error(`${role} worker configuration is invalid`)
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 },
    async (request, response) => {
      const remote = request.socket.remoteAddress
      if (
        remote !== "127.0.0.1" &&
        remote !== "::1" &&
        remote !== "::ffff:127.0.0.1"
      )
        return send(response, 403, { error: "Loopback access only" })
      if (request.method === "GET" && request.url === "/health")
        return send(response, 200, { ready: true, role })
      const expectedPath = `/${role}`
      if (request.method !== "POST" || request.url !== expectedPath)
        return send(response, 404, { error: "Not found" })
      if (
        !equalSecret(
          token,
          request.headers.authorization?.replace(/^Bearer\s+/i, "")
        )
      )
        return send(response, 401, { error: "Unauthorized" })
      try {
        const result = await handler(await readJson(request, maxBodyBytes))
        return send(response, 200, result === undefined ? { ok: true } : result)
      } catch (error) {
        const status =
          error?.code === "IDEMPOTENCY_CONFLICT"
            ? 409
            : Number.isInteger(error?.statusCode)
              ? error.statusCode
              : 400
        return send(response, status, {
          error: `${role} operation could not be completed`,
        })
      }
    }
  )
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`${role} worker ready on 127.0.0.1:${port}\n`)
  })
  server.on("error", (error) => {
    process.stderr.write(
      `${role} worker failed to listen: ${error.code || "error"}\n`
    )
    process.exitCode = 1
  })
  return server
}

export async function callWorker(url, token, path, payload, timeoutMs = 30000) {
  if (!url || !token) throw new Error("Payment worker is not configured")
  const endpoint = new URL(path, url)
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1")
    throw new Error("Payment worker URL must be loopback HTTP")
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const result = await response.json()
    if (!response.ok) {
      const error = new Error(
        result.error || "Payment worker rejected the operation"
      )
      error.statusCode = response.status
      throw error
    }
    return result
  } finally {
    clearTimeout(timer)
  }
}
