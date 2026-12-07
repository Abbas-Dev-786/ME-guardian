import { timingSafeEqual } from "node:crypto"

export function authorizedPaymentWorkerRequest(request, secret) {
  if (typeof secret !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(secret))
    return false
  const value = request.headers.get("authorization") || ""
  const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(value)
  if (!match) return false
  const expected = Buffer.from(secret, "utf8")
  const provided = Buffer.from(match[1], "utf8")
  return (
    expected.length === provided.length && timingSafeEqual(expected, provided)
  )
}
