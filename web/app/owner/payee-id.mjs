import { keccak256, stringToHex } from "viem"

// People type the supplier name they approved (for example "northwind_tools").
// The vault stores a supplier as the keccak256 hash of that name, so derive the
// ID here. Registration lowercases the name before hashing
// (server/vendor/cloudflare.mjs), so lowercase it here too: "Northwind_Tools"
// and "northwind_tools" are the same supplier. A full 32-byte ID, such as one
// the invoice model returns, is kept as it is. An empty value stays empty.
export function toPayeeId(value) {
  const text = String(value || "").trim()
  if (!text) return ""
  if (/^0x[0-9a-f]{64}$/i.test(text)) return text
  return keccak256(stringToHex(text.toLowerCase()))
}
