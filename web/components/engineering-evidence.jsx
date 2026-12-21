import Link from "next/link"
import { ArrowRight } from "lucide-react"

const REPO = "https://github.com/Abbas-Dev-786/ME-guardian/blob/main"
const linkClass =
  "inline-flex items-center gap-2 text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"

// Each claim is stated in the README or docs/architecture.md and backed by
// evidence/acceptance/DEMO-01.json or the contracts.
const items = [
  {
    title: "14 ordered on-chain policy checks",
    text: "The vault runs them in order and returns the first failure as a reason code: frozen, mandate, expiry, policy version, asset, supplier, recipient, caps and balance.",
  },
  {
    title: "A live model proposes",
    text: "Three recorded runs on 2026-12-10 used a real Groq model. Its proposal has no authority. The vault decides.",
  },
  {
    title: "Signed intents, sent by a relayer",
    text: "The agent signs a payment intent. A separate relayer broadcasts it and pays gas. It has no owner power and cannot forge an agent signature.",
  },
  {
    title: "A public verifier",
    text: "Look up any decision from approved vaults without a wallet. It shows the intent and the supplier record as they were at decision time.",
  },
]

export function EngineeringEvidence() {
  return (
    <section
      aria-labelledby="engineering-evidence"
      className="border-t border-[#dce3dc] bg-white"
    >
      <div className="mx-auto max-w-[1200px] px-5 py-14 sm:px-10">
        <h2
          id="engineering-evidence"
          className="text-2xl font-semibold tracking-[-0.02em]"
        >
          What is built, and where to check it
        </h2>
        <p className="mt-3 max-w-2xl text-[#46605a]">
          Testnet only, test funds, no independent audit.
        </p>
        <ul className="mt-8 grid gap-8 sm:grid-cols-2 sm:gap-10">
          {items.map((item) => (
            <li key={item.title}>
              <h3 className="text-lg font-semibold">{item.title}</h3>
              <p className="mt-2 text-[#46605a]">{item.text}</p>
            </li>
          ))}
        </ul>
        <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-3">
          <Link href="/demo" className={linkClass}>
            Guided demo
            <ArrowRight aria-hidden="true" className="size-4" />
          </Link>
          <Link href="/verify" className={linkClass}>
            Public verifier
            <ArrowRight aria-hidden="true" className="size-4" />
          </Link>
          <a
            href={`${REPO}/docs/architecture.md#the-vaults-ordered-checks`}
            className={linkClass}
          >
            The 14 checks
            <ArrowRight aria-hidden="true" className="size-4" />
          </a>
          <a href={`${REPO}/docs/submission.md`} className={linkClass}>
            Submission notes and run records
            <ArrowRight aria-hidden="true" className="size-4" />
          </a>
        </div>
      </div>
    </section>
  )
}
