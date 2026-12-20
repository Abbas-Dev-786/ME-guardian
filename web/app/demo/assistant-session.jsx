import Link from "next/link"
import { ArrowRight, CircleCheck, CircleX } from "lucide-react"
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }

const session = demoExamples.assistantSession
const evidence =
  "https://github.com/Abbas-Dev-786/ME-guardian/tree/main/evidence/assistant-mcp-session"

// A recorded session in which an off-the-shelf AI assistant chose Guardian's
// MCP tools itself from plain-language requests.
export function AssistantSession() {
  if (!session) return null
  return (
    <section aria-labelledby="assistant-session-heading" className="mt-12">
      <h2
        id="assistant-session-heading"
        className="text-2xl font-semibold tracking-[-0.02em]"
      >
        An AI assistant, asked in plain words
      </h2>
      <p className="mt-2 max-w-[62ch] leading-7 text-[#46605a]">
        On {session.recordedAtUtc.slice(0, 10)}, {session.client} ran{" "}
        <code>{session.server}</code> with an agent key and a one-day
        credential, on a test vault on the live deployment. Nobody told it which
        tools to call. A logging proxy recorded the calls it chose.
      </p>
      <ol className="mt-4 divide-y divide-[#dce3dc] border-y border-[#dce3dc]">
        {session.runs.map((item) => {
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
              <blockquote className="mt-2 max-w-[60ch] border-l-2 border-[#c9d4cb] pl-3 text-sm leading-6 text-[#2f4a42]">
                &ldquo;{item.prompt}&rdquo;
              </blockquote>
              <p className="mt-2 text-sm text-[#55695f]">
                Tools it chose: <code>{item.tools}</code>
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
        The tool calls, the assistant&rsquo;s own summary and the limits of this
        record are in{" "}
        <a
          className="font-medium text-[#214c40] underline underline-offset-4"
          href={evidence}
        >
          evidence/assistant-mcp-session
        </a>
        .
      </p>
    </section>
  )
}
