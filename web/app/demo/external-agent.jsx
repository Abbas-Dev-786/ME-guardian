import Link from "next/link"
import { ArrowRight, CircleCheck, CircleX } from "lucide-react"
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }

const run = demoExamples.externalAgent

// A recorded run of a separate agent that used only Guardian's MCP tools.
export function ExternalAgent() {
  if (!run) return null
  return (
    <section aria-labelledby="external-agent-heading" className="mt-12">
      <h2
        id="external-agent-heading"
        className="text-2xl font-semibold tracking-[-0.02em]"
      >
        A separate agent, connected through MCP
      </h2>
      <p className="mt-2 max-w-[62ch] leading-7 text-[#46605a]">
        On {run.recordedAtUtc.slice(0, 10)} a scripted MCP client with its own
        key and a one-day credential paid from a test vault on the live
        deployment. It started the <code>guardian-agent-mcp</code> server and
        used only its tools ({run.tools.join(", ")}). It never called Guardian
        directly and Guardian never held its key.
      </p>
      <ol className="mt-4 divide-y divide-[#dce3dc] border-y border-[#dce3dc]">
        {run.runs.map((item) => {
          const paid = item.outcome === "Payment executed"
          return (
            <li key={item.id} className="py-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <h3 className="text-lg font-semibold">{item.title}</h3>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium ${paid ? "bg-[#d4ead2] text-[#1f4a2f]" : "bg-[#f8e5d7] text-[#6f4223]"}`}
                >
                  {paid ? (
                    <CircleCheck aria-hidden="true" className="size-4" />
                  ) : (
                    <CircleX aria-hidden="true" className="size-4" />
                  )}
                  {item.outcome}
                </span>
              </div>
              <p className="mt-1 text-sm text-[#55695f]">
                Tools: <code>{item.tool}</code>
              </p>
              <p className="mt-2 max-w-[60ch] text-sm leading-6 break-words text-[#46605a]">
                {item.detail}
              </p>
              <Link
                href={`/verify/decisions/${item.txHash}`}
                className="mt-3 inline-flex min-h-6 items-center gap-2 text-sm font-semibold text-[#214c40] underline underline-offset-4"
              >
                Open the on-chain record
                <ArrowRight aria-hidden="true" className="size-4" />
              </Link>
            </li>
          )
        })}
      </ol>
      <p className="mt-3 text-sm text-[#55695f]">
        The script and its full transcript are in{" "}
        <a
          className="font-medium text-[#214c40] underline underline-offset-4"
          href="https://github.com/Abbas-Dev-786/ME-guardian/tree/main/evidence/external-mcp-agent"
        >
          evidence/external-mcp-agent
        </a>
        .
      </p>
    </section>
  )
}
