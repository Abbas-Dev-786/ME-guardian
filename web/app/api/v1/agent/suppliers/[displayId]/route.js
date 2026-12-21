import "server-only"
import { supplierStatus } from "@/server/agents/supplier-status.mjs"
import { runV1 } from "@/server/agents/v1-route.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Whether this vault has an approved supplier with the given payee ID.
export async function GET(request, { params }) {
  const { displayId } = await params
  return runV1(request, supplierStatus, displayId)
}
