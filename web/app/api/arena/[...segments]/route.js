import "server-only"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

async function dispatch(request, method) {
  if (process.env.GUARDIAN_RUNTIME !== "cloudflare")
    return Response.json(
      {
        error: "The arena is available only through the Cloudflare deployment.",
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  try {
    const { cloudflareArenaHandlers } =
      await import("@/server/arena/cloudflare-route.mjs")
    const handlers = await cloudflareArenaHandlers()
    return await handlers[method](request)
  } catch {
    return Response.json(
      { error: "Arena service unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    )
  }
}

export async function GET(request) {
  return dispatch(request, "GET")
}

export async function POST(request) {
  return dispatch(request, "POST")
}
