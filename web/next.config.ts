import type { NextConfig } from "next"

// Response headers for every route. The owner console asks a wallet to sign
// and send transactions, so the pages must never be framed by another site.
// These headers do not restrict scripts, styles or connections, so wallet
// extensions and the verifier's in-browser chain reads keep working.
export const securityHeaders = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=()",
  },
  {
    key: "Strict-Transport-Security",
    value: "max-age=31536000; includeSubDomains",
  },
]

const nextConfig: NextConfig = {
  serverExternalPackages: ["meta-earth-js-sdk"],
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }]
  },
}

export default nextConfig
