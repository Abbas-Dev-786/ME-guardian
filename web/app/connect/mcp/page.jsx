import { SiteHeader } from "@/components/site-header"
import { ConnectMcp } from "./connect-flow"

export const metadata = {
  title: "Connect a coding agent",
  referrer: "no-referrer",
}
export const dynamic = "force-dynamic"

export default async function ConnectMcpPage({ searchParams }) {
  const query = await searchParams
  // The code alone grants nothing. Only a string is passed on.
  const code = typeof query?.code === "string" ? query.code.slice(0, 32) : ""
  return (
    <div className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <SiteHeader />
      <main className="mx-auto max-w-[1000px] px-5 pt-10 pb-20 sm:px-10 sm:pt-14">
        <h1 className="text-4xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-5xl">
          Connect a coding agent
        </h1>
        <p className="mt-4 max-w-[60ch] text-lg leading-8 text-[#46605a]">
          Approve a connection that your coding agent started. You choose the
          vault, the permissions and how long they last.
        </p>
        <div className="mt-9">
          <ConnectMcp initialCode={code} />
        </div>
      </main>
    </div>
  )
}
