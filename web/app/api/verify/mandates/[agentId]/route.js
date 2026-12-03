import { verifiedMandate } from "@/server/verification/runtime.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(_request, context) {
  try {
    const { agentId } = await context.params
    if (!/^[1-9][0-9]{0,77}$/.test(agentId)) {
      return Response.json({ error: "Invalid mandate ID" }, { status: 400 })
    }
    const id = BigInt(agentId)
    if (id >= 2n ** 256n)
      return Response.json({ error: "Invalid mandate ID" }, { status: 400 })
    return Response.json(await verifiedMandate(id), {
      headers: { "Cache-Control": "no-store" },
    })
  } catch {
    return Response.json(
      { error: "Mandate data unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  }
}
