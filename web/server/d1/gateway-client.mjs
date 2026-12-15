// A D1-compatible binding that forwards statements to the local D1 gateway.
// It implements the subset of the D1 API that Guardian code uses:
// prepare().bind().first()/run()/all() and batch().
function statement(send, sql, params) {
  const self = {
    sql,
    params,
    bind(...args) {
      // JSON would turn undefined and NaN into null, so refuse them here.
      for (const value of args)
        if (
          value !== null &&
          typeof value !== "string" &&
          !(typeof value === "number" && Number.isFinite(value))
        )
          throw new TypeError("Unsupported D1 parameter")
      return statement(send, sql, args)
    },
    async first(column) {
      const [result] = await send([self], false)
      const row = result.results[0] ?? null
      return column === undefined || row === null ? row : row[column]
    },
    async run() {
      const [result] = await send([self], false)
      return { success: true, results: result.results, meta: result.meta }
    },
    async all() {
      const [result] = await send([self], false)
      return { success: true, results: result.results, meta: result.meta }
    },
  }
  return self
}

export function createGatewayD1({
  url,
  token,
  database,
  fetchImpl = fetch,
  timeoutMs = 15000,
}) {
  const base = new URL(url)
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1")
    throw new Error("D1 gateway URL must be loopback HTTP")
  if (!token || !/^[a-z][a-z0-9-]{0,30}$/.test(database || ""))
    throw new Error("D1 gateway is not configured")
  const endpoint = new URL(`/${database}/query`, base)
  async function send(statements, batch) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          batch,
          statements: statements.map(({ sql, params }) => ({ sql, params })),
        }),
        signal: controller.signal,
      })
      const payload = await response.json()
      if (!response.ok) {
        const error = new Error(payload.error || "D1 gateway request failed")
        error.statusCode = response.status
        throw error
      }
      return payload.results
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    prepare(sql) {
      return statement(send, sql, [])
    },
    async batch(statements) {
      const results = await send(statements, true)
      return results.map((result) => ({
        success: true,
        results: result.results,
        meta: result.meta,
      }))
    },
  }
}
