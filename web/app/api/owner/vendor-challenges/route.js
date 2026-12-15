import "server-only"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST(request) {
  try {
    const { cloudflareVendorHandlers } =
      await import("@/server/vendor/cloudflare-route.mjs")
    return await (await cloudflareVendorHandlers()).challenge(request)
  } catch {
    return Response.json(
      { error: "Vendor service unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  }
}
