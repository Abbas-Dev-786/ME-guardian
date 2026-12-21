import Link from "next/link"
import { ArrowRight } from "lucide-react"
import demoExamples from "@/shared/demo-examples.json" with { type: "json" }

const repo = "https://github.com/Abbas-Dev-786/ME-guardian/tree/main"
const changed = demoExamples.scenarios.find(
  (item) => item.id === "changed-address"
)

const linkClass =
  "inline-flex min-h-6 items-center gap-1.5 text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"

// Every claim here is backed by docs/architecture.md, docs/submission.md,
// docs/security.md (item 8) or a file under evidence/.
const rows = [
  {
    title:
      "14 policy checks enforced by the GuardianVault contract on chain 400",
    detail:
      "The vault runs the checks in a fixed order and records PaymentDenied with a reason code. The three recorded runs used the original demo vault, an older build without owner review holds.",
    links: [
      {
        label: "Open the changed-address denial",
        href: `/verify/decisions/${changed.txHash}`,
        internal: true,
      },
      {
        label: "List of checks",
        href: `${repo}/docs/architecture.md#the-vaults-ordered-checks`,
      },
    ],
  },
  {
    title: "A live Groq model call reads the invoices",
    detail:
      "In the recorded runs of 2026-12-10 a real Groq model read the invoice and proposed the payment. It has no authority over funds. The browser preview below makes no model call.",
    links: [
      {
        label: "Run records (DEMO-01)",
        href: `${repo}/evidence/acceptance/DEMO-01.json`,
      },
      {
        label: "Model qualification",
        href: `${repo}/evidence/model/groq-qualification.json`,
      },
    ],
  },
  {
    title: "Agent-signed intents are submitted by a relayer",
    detail:
      "On factory vaults the agent signs the payment intent with its own key and a relayer broadcasts it. In the three recorded runs on the original vault, a hosted signer signed instead. Separately written agents ran against production with the agent key.",
    links: [
      {
        label: "Independent agent (12 of 12 checks)",
        href: `${repo}/evidence/phase5/independent-agent`,
      },
      {
        label: "MCP agent transcript",
        href: `${repo}/evidence/external-mcp-agent`,
      },
    ],
  },
  {
    title: "Public verification, no wallet",
    detail:
      "Anyone can look up a payment or an agent's mandate. The verifier reads the decision from the chain.",
    links: [
      { label: "Verify a payment or agent", href: "/verify", internal: true },
    ],
  },
]

export function WhatIsReal() {
  return (
    <section
      aria-labelledby="real-heading"
      className="mt-8 rounded-2xl border border-[#cfd9d0] bg-white p-5 sm:p-7"
    >
      <h2
        id="real-heading"
        className="text-2xl font-semibold tracking-[-0.02em]"
      >
        What is real
      </h2>
      <p className="mt-2 max-w-[60ch] text-sm leading-6 text-[#55695f]">
        This is a testnet with test MEC on chain 400. Each item links to its
        evidence.
      </p>
      <ul className="mt-4 divide-y divide-[#dce3dc] border-y border-[#dce3dc]">
        {rows.map((row) => (
          <li key={row.title} className="py-4">
            <h3 className="font-semibold">{row.title}</h3>
            <p className="mt-1 max-w-[62ch] text-sm leading-6 text-[#46605a]">
              {row.detail}
            </p>
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
              {row.links.map((link) =>
                link.internal ? (
                  <Link key={link.href} href={link.href} className={linkClass}>
                    {link.label}
                    <ArrowRight aria-hidden="true" className="size-4" />
                  </Link>
                ) : (
                  <a
                    key={link.href}
                    href={link.href}
                    target="_blank"
                    rel="noreferrer"
                    className={linkClass}
                  >
                    {link.label}
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                )
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
