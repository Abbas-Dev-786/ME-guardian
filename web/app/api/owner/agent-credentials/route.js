import "server-only"
import {
  issueForOwner,
  listForOwner,
} from "@/server/agents/owner-credentials.mjs"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(request) {
  return listForOwner(request)
}

export async function POST(request) {
  return issueForOwner(request)
}
