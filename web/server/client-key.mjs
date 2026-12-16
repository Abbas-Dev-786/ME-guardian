import { createHash } from "node:crypto"

// A budget key for the client behind a request. IPv6 clients are grouped by
// their /64, which one client controls in full, so rotating addresses inside
// it does not reset the limit. Only a hash is stored.
export function clientBudgetKey(request, prefix) {
  const ip = request.headers.get("cf-connecting-ip") || "local"
  const network = ip.includes(":")
    ? ip
        .split(":")
        .slice(0, 4)
        .map((part) => part.toLowerCase())
        .join(":")
    : ip
  return `${prefix}:${createHash("sha256").update(network).digest("hex")}`
}
