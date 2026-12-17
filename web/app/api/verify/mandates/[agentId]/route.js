import { publicRateLimit } from "@/server/public-limit.mjs"
import { verifiedMandate } from "@/server/verification/runtime.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request, context) {
  const limited = await publicRateLimit(request, "verify-ip")
  if (limited) return limited
  try {
    const { agentId } = await context.params
    if (!/^[1-9][0-9]{0,77}$/.test(agentId)) {
      return Response.json({ error: "Invalid mandate ID" }, { status: 400 })
    }
    const id = BigInt(agentId)
    if (id >= 2n ** 256n)
      return Response.json({ error: "Invalid mandate ID" }, { status: 400 })
    const vault = request.nextUrl.searchParams.get("vault")
    if (vault !== null && !/^0x[0-9a-fA-F]{40}$/.test(vault))
      return Response.json({ error: "Invalid vault address" }, { status: 400 })
    return Response.json(await verifiedMandate(id, vault || undefined), {
      headers: { "Cache-Control": "no-store" },
    })
  } catch (error) {
    if (error?.name === "RejectedVault")
      return Response.json(
        { error: "Vault is not recognised by this platform" },
        { status: 404, headers: { "Cache-Control": "no-store" } }
      )
    // Only the error class is logged: no addresses, IDs or values.
    console.error("Mandate lookup failed:", error?.name || "unknown")
    return Response.json(
      { error: "Mandate data unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  }
}
