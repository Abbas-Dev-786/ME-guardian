export function exactBaseUnits(text, decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
    throw new Error("Invalid asset precision.")
  if (typeof text !== "string" || !/^(0|[1-9]\d*)(\.\d+)?$/.test(text))
    throw new Error("Enter a non-negative decimal amount.")
  const [whole, fraction = ""] = text.split(".")
  if (/[1-9]/.test(fraction.slice(decimals)))
    throw new Error(`This asset supports at most ${decimals} decimal places.`)
  const units = BigInt(
    whole + fraction.slice(0, decimals).padEnd(decimals, "0")
  )
  if (units >= 1n << 256n) throw new Error("Amount exceeds the asset limit.")
  return units
}
