import { verifiedMandate } from "@/server/verification/runtime.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request, context) {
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
  } catch {
    return Response.json(
      { error: "Mandate data unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  }
}
