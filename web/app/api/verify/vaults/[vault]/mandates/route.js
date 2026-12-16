import { publicVaultMandates } from "@/server/verification/vault-mandates.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request, { params }) {
  try {
    const { vault } = await params
    const client = request.headers.get("cf-connecting-ip") || "local"
    return Response.json(await publicVaultMandates(vault, client), {
      headers: { "Cache-Control": "no-store" },
    })
  } catch (error) {
    if (error?.name === "RateLimited")
      return Response.json(
        { error: "Too many requests. Try again in a minute." },
        { status: 429, headers: { "Cache-Control": "no-store" } }
      )
    if (error?.name === "RejectedVault")
      return Response.json(
        { error: "Vault is not recognised by this platform" },
        { status: 404, headers: { "Cache-Control": "no-store" } }
      )
    console.error("Vault mandate list failed:", error?.name || "unknown")
    return Response.json(
      { error: "Mandate data unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  }
}
