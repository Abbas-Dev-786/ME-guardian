import { createServer } from "node:http"

// Serves a Cloudflare Worker `fetch` handler from a loopback Node process.
// Local role processes use this so the signer, relayer and jobs code is the
// hosted code. Authorization stays the Worker's own bearer-token check; this
// shell only adds the loopback restriction and request limits.
function isLoopback(address) {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  )
}

async function readBody(request, maxBytes) {
  const declared = Number(request.headers["content-length"] || 0)
  if (declared > maxBytes) throw new Error("Request too large")
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) throw new Error("Request too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function send(response, status, headers, body) {
  response.writeHead(status, {
    ...headers,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    connection: "close",
  })
  response.end(body)
}

export function startWorkerHost({
  role,
  worker,
  env,
  port,
  maxBodyBytes = 100_000,
}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error(`${role} host port is invalid`)
  if (typeof worker?.fetch !== "function")
    throw new Error(`${role} host needs a Worker with a fetch handler`)
  const server = createServer(
    { requestTimeout: 30000, headersTimeout: 5000, maxHeaderSize: 8192 },
    async (incoming, outgoing) => {
      if (!isLoopback(incoming.socket.remoteAddress))
        return send(
          outgoing,
          403,
          { "content-type": "application/json" },
          JSON.stringify({ error: "Loopback access only" })
        )
      if (incoming.method === "GET" && incoming.url === "/health")
        return send(
          outgoing,
          200,
          { "content-type": "application/json" },
          JSON.stringify({ ready: true, role })
        )
      try {
        const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD"
        const request = new Request(
          new URL(incoming.url, `http://127.0.0.1:${port}`),
          {
            method: incoming.method,
            headers: incoming.headers,
            body: hasBody ? await readBody(incoming, maxBodyBytes) : undefined,
          }
        )
        const result = await worker.fetch(request, env)
        return send(
          outgoing,
          result.status,
          {
            "content-type":
              result.headers.get("content-type") || "application/json",
          },
          Buffer.from(await result.arrayBuffer())
        )
      } catch (error) {
        const tooLarge = error?.message === "Request too large"
        return send(
          outgoing,
          tooLarge ? 413 : 400,
          { "content-type": "application/json" },
          JSON.stringify({ error: `${role} request could not be completed` })
        )
      }
    }
  )
  server.listen(port, "127.0.0.1")
  return server
}
