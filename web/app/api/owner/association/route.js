import { identityHandlers } from "@/server/identity/runtime.mjs"

export const runtime = "nodejs"

export async function POST(request) {
  try {
    return await (await identityHandlers()).association(request)
  } catch {
    return Response.json(
      { error: "Identity service unavailable" },
      { status: 503 }
    )
  }
}
