import { publicVaultMandates } from "@/server/verification/vault-mandates.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(_request, { params }) {
  try {
    const { vault } = await params
    return Response.json(await publicVaultMandates(vault), {
      headers: { "Cache-Control": "no-store" },
    })
  } catch (error) {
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
