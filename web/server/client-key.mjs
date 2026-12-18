import { createHash } from "node:crypto"

// Expands an IPv6 literal into its eight 16-bit groups. Handles "::" anywhere
// and a trailing dotted IPv4 part. Returns null for anything that is not a
// valid IPv6 address.
function ipv6Groups(address) {
  let text = address.toLowerCase()
  const zone = text.indexOf("%")
  if (zone !== -1) text = text.slice(0, zone)
  const dotted = text.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (dotted) {
    const octets = dotted[2].split(".").map(Number)
    if (octets.some((octet) => octet > 255)) return null
    const hex = (a, b) => ((a << 8) | b).toString(16)
    text = `${dotted[1]}${hex(octets[0], octets[1])}:${hex(octets[2], octets[3])}`
  }
  const halves = text.split("::")
  if (halves.length > 2) return null
  const parse = (part) => (part === "" ? [] : part.split(":"))
  const head = parse(halves[0])
  const tail = halves.length === 2 ? parse(halves[1]) : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [
    ...head,
    ...Array(halves.length === 2 ? missing : 0).fill("0"),
    ...tail,
  ]
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null
  return groups.map((group) => parseInt(group, 16))
}

// The part of a client address that one client controls: the whole IPv4
// address, or the /64 of an IPv6 address. An IPv4-mapped IPv6 address
// (::ffff:a.b.c.d) counts as that IPv4 address. Anything unparseable keeps its
// exact text, so it can only share a budget with itself.
function budgetNetwork(ip) {
  if (!ip.includes(":")) return ip
  const groups = ipv6Groups(ip)
  if (!groups) return ip.toLowerCase()
  const mapped =
    groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff
  if (mapped)
    return [
      groups[6] >> 8,
      groups[6] & 255,
      groups[7] >> 8,
      groups[7] & 255,
    ].join(".")
  return groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")
}

// A budget key for the client behind a request. IPv6 clients are grouped by
// their /64, which one client controls in full, so rotating addresses inside
// it does not reset the limit. Only a hash is stored.
export function clientBudgetKey(request, prefix) {
  const ip = request.headers.get("cf-connecting-ip") || "local"
  return `${prefix}:${createHash("sha256").update(budgetNetwork(ip)).digest("hex")}`
}
