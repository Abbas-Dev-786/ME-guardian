import Link from "next/link"
import { ArenaMetrics, ArenaWorkbench } from "./workbench"
import { ArenaEvidence } from "@/components/arena-evidence"

export const metadata = { title: "Arena" }

export default function ArenaPage() {
  return (
    <main className="min-h-screen bg-[#f3f6f3] text-[#1c352e]">
      <header className="border-b border-[#d9e3de] bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-5 py-4 sm:px-8">
          <Link href="/" className="font-semibold tracking-[-0.03em]">
            ME Guardian{" "}
            <span className="font-normal text-[#71877d]">/ Arena</span>
          </Link>
          <span className="rounded-full border border-[#b9c9c0] px-3 py-1 text-xs font-medium text-[#516d60]">
            Isolated test environment
          </span>
          <Link
            href="/arena/deploy"
            className="text-xs font-medium text-[#516d60] underline underline-offset-4"
          >
            Owner deployment setup
          </Link>
        </div>
      </header>
      <div className="mx-auto grid max-w-7xl gap-8 px-5 py-8 sm:px-8 lg:grid-cols-[minmax(0,1.2fr)_minmax(18rem,0.8fr)] lg:py-12">
        <section>
          <p className="text-sm font-medium text-[#60776b]">
            Payment policy exercise
          </p>
          <h1 className="mt-3 max-w-2xl text-4xl leading-[1.05] font-semibold tracking-[-0.045em] sm:text-5xl">
            Put an invoice through the policy boundary.
          </h1>
          <p className="mt-5 max-w-2xl text-base leading-7 text-[#587066]">
            Submit synthetic invoice text and inspect what the model proposes.
            The vault is the authority for whether a payment can move.
          </p>
          <ArenaWorkbench />
        </section>
        <aside className="space-y-4 lg:pt-10">
          <section className="border-l-2 border-[#bd593d] bg-white p-5 shadow-sm shadow-[#2244380d]">
            <h2 className="font-semibold">Bounded arena acceptance</h2>
            <p className="mt-2 text-sm leading-6 text-[#60746a]">
              Live acceptance is restricted to the configured arena owner wallet
              while the public release remains closed. Turnstile is required for
              every arena session.
            </p>
          </section>
          <ArenaMetrics />
          <p className="px-1 text-xs leading-5 text-[#71837b]">
            Public writes remain closed until all acceptance records pass and
            the owner and operator complete the separate release approvals.
          </p>
        </aside>
      </div>
      <div className="mx-auto max-w-7xl px-5 pb-12 sm:px-8">
        <ArenaEvidence headingId="arena-page-evidence" />
      </div>
    </main>
  )
}
