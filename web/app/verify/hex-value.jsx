// Shows a long hex value (address, hash) in a monospace face. The value is cut
// into short groups that wrap as whole units, so a narrow screen breaks lines
// between groups instead of in the middle of a group. Copying the text still
// gives the full, unbroken value.
export function HexValue({ value, className = "" }) {
  const text = String(value ?? "")
  const groups = text.match(/.{1,10}/g) || []
  return (
    <span className={`font-mono ${className}`}>
      {groups.map((group, index) => (
        <span key={index} className="inline-block">
          {group}
        </span>
      ))}
    </span>
  )
}
