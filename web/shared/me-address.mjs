// Converts a 0x EVM address to the account's me1... address (bech32, prefix
// "me"). The conversion is a pure re-encoding of the same 20 bytes, so it
// needs no network call and no secret. It matches the ME SDK's
// wallet.convert0xToMeAddress (see tests/me-address.test.mjs).
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

function polymod(values) {
  let checksum = 1
  for (const value of values) {
    const top = checksum >>> 25
    checksum = ((checksum & 0x1ffffff) << 5) ^ value
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) checksum ^= GENERATORS[i]
    }
  }
  return checksum >>> 0
}

function expandPrefix(prefix) {
  return [
    ...[...prefix].map((c) => c.charCodeAt(0) >> 5),
    0,
    ...[...prefix].map((c) => c.charCodeAt(0) & 31),
  ]
}

function toFiveBitGroups(bytes) {
  const groups = []
  let acc = 0
  let bits = 0
  for (const byte of bytes) {
    acc = (acc << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      groups.push((acc >> bits) & 31)
    }
    acc &= (1 << bits) - 1
  }
  if (bits > 0) groups.push((acc << (5 - bits)) & 31)
  return groups
}

export function evmToMeAddress(address, prefix = "me") {
  if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error("Expected a 0x EVM address")
  }
  const bytes = address
    .slice(2)
    .match(/../g)
    .map((pair) => parseInt(pair, 16))
  const data = toFiveBitGroups(bytes)
  const mod = polymod([...expandPrefix(prefix), ...data, 0, 0, 0, 0, 0, 0]) ^ 1
  const checksum = Array.from(
    { length: 6 },
    (_, i) => (mod >>> (5 * (5 - i))) & 31
  )
  return `${prefix}1${[...data, ...checksum].map((v) => CHARSET[v]).join("")}`
}
