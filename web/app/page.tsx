import Link from "next/link"
import {
  ArrowRight,
  Check,
  Fingerprint,
  ShieldCheck,
  WalletCards,
} from "lucide-react"

export default function Page() {
  return (
    <main className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <div className="mx-auto max-w-[1440px] px-5 sm:px-10 lg:px-16">
        <header className="flex h-20 items-center justify-between border-b border-[#dce3dc]">
          <Link
            href="/"
            className="flex items-center gap-2.5 text-xl font-semibold tracking-tight"
          >
            <span className="grid size-9 place-items-center rounded-xl bg-[#214c40] text-white">
              <ShieldCheck className="size-5" />
            </span>
            guardian<span className="text-[#709087]">.</span>
          </Link>
          <nav
            aria-label="Main navigation"
            className="flex items-center gap-4 text-sm font-medium sm:gap-8"
          >
            <Link
              href="/verify"
              className="hidden text-[#506961] hover:text-[#214c40] sm:block"
            >
              Verify a decision
            </Link>
            <Link
              href="/owner"
              className="rounded-full bg-[#214c40] px-5 py-2.5 text-white hover:bg-[#173a30]"
            >
              Manage your vault
            </Link>
          </nav>
        </header>

        <section className="grid gap-12 pt-16 pb-20 lg:grid-cols-[1fr_0.9fr] lg:items-center lg:gap-20 lg:pt-24 lg:pb-28">
          <div className="max-w-2xl">
            <div className="mb-7 inline-flex items-center gap-2 rounded-full border border-[#d3e0d8] bg-white px-3 py-1.5 text-xs font-semibold text-[#42675a]">
              <span className="size-1.5 rounded-full bg-[#72a78d]" /> Agent
              payments on ME Hub testnet
            </div>
            <h1 className="max-w-[16ch] text-[clamp(2.75rem,5.5vw,5.25rem)] leading-[1.02] font-semibold tracking-[-0.055em]">
              Let your agent request payments. You stay in control.
            </h1>
            <p className="mt-7 max-w-lg text-lg leading-8 text-[#61746b]">
              Guardian checks payment requests against the spending limits and
              suppliers you approve. Anyone can inspect the resulting decision.
            </p>
            <div className="mt-9 flex flex-wrap items-center gap-4">
              <Link
                href="/owner"
                className="inline-flex items-center gap-3 rounded-full bg-[#214c40] px-6 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-[#173a30]"
              >
                Set up your vault <ArrowRight className="size-4" />
              </Link>
              <Link
                href="/verify"
                className="inline-flex items-center gap-2 rounded-full px-3 py-3 text-sm font-semibold text-[#315b4d] hover:text-[#173a30]"
              >
                Check a payment <ArrowRight className="size-4" />
              </Link>
            </div>
          </div>
          <div className="relative overflow-hidden rounded-[2rem] bg-[#183d33] p-6 text-white shadow-[0_28px_70px_-28px_rgba(20,60,45,0.38)] sm:p-10">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-24 -right-24 size-72 rounded-full border border-white/10"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-12 -right-12 size-72 rounded-full border border-white/10"
            />
            <div className="relative flex items-center justify-between">
              <div className="flex items-center gap-3 text-sm font-medium text-[#c2d7cd]">
                <span className="grid size-10 place-items-center rounded-xl bg-white/10">
                  <ShieldCheck className="size-5" />
                </span>
                Guardian vault
              </div>
              <span className="rounded-full bg-white/10 px-3 py-1 text-xs text-[#d2e8dc]">
                Owner controlled
              </span>
            </div>
            <div className="relative mt-16 max-w-sm">
              <p className="text-sm text-[#aac5b7]">
                A clearer way to delegate
              </p>
              <p className="mt-3 text-3xl leading-tight font-medium tracking-tight sm:text-4xl">
                Your rules.
                <br />
                Every payment.
              </p>
            </div>
            <div className="relative mt-12 space-y-2">
              {[
                "Approved destinations",
                "Spending limits",
                "Verifiable decisions",
              ].map((item) => (
                <div
                  key={item}
                  className="flex items-center justify-between rounded-xl border border-white/10 bg-white/[0.06] px-4 py-3.5 text-sm"
                >
                  <span>{item}</span>
                  <Check className="size-4 text-[#a9d7bb]" />
                </div>
              ))}
            </div>
          </div>
        </section>

        <section
          aria-label="How Guardian works"
          className="grid gap-8 border-t border-[#dce3dc] py-10 sm:grid-cols-3 sm:gap-10"
        >
          {[
            {
              icon: Fingerprint,
              title: "Connect your agent",
              text: "Connect the owner wallet, check your ME ID, and enroll an agent.",
            },
            {
              icon: WalletCards,
              title: "Choose the rules",
              text: "Fund the vault, set spending limits, and approve suppliers.",
            },
            {
              icon: ShieldCheck,
              title: "Follow each decision",
              text: "Review whether a payment was executed or denied. No wallet is needed to verify it.",
            },
          ].map(({ icon: Icon, title, text }) => (
            <div key={title} className="flex gap-4">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#e6eee8] text-[#315e4f]">
                <Icon className="size-5" />
              </span>
              <div>
                <h2 className="font-semibold">{title}</h2>
                <p className="mt-1 text-sm leading-6 text-[#718278]">{text}</p>
              </div>
            </div>
          ))}
        </section>
      </div>
    </main>
  )
}
