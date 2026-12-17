import { WalletChallenge } from "./wallet-challenge"
import Link from "next/link"
import { ShieldCheck, ArrowUpRight } from "lucide-react"

export const metadata = { title: "Owner console" }

export default function OwnerPage() {
  return (
    <main className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <header className="border-b border-[#dce4de] bg-[#f6f7f3]">
        <div className="mx-auto flex h-20 max-w-[1440px] items-center justify-between px-5 sm:px-10 lg:px-16">
          <Link
            href="/"
            className="flex items-center gap-2.5 text-xl font-semibold tracking-tight"
          >
            <span className="grid size-9 place-items-center rounded-xl bg-[#214c40] text-white">
              <ShieldCheck className="size-5" />
            </span>
            guardian<span className="text-[#709087]">.</span>
          </Link>
          <Link
            href="/verify"
            className="inline-flex items-center gap-1.5 text-sm font-medium text-[#506961] hover:text-[#214c40]"
          >
            Public verifier <ArrowUpRight className="size-4" />
          </Link>
        </div>
      </header>
      <div className="mx-auto max-w-[1200px] px-5 pt-10 pb-20 sm:px-10 lg:pt-14">
        <div className="mb-9 flex flex-wrap items-end justify-between gap-6">
          <div>
            <p className="mb-3 text-sm font-medium text-[#648175]">
              Owner workspace
            </p>
            <h1 className="text-4xl font-semibold tracking-[-0.045em] sm:text-5xl">
              Keep your agent&apos;s payments in your control.
            </h1>
            <p className="mt-3 max-w-xl text-sm leading-6 text-[#6a7e73]">
              Guardian lets an agent request payments from your vault. You set
              the limits and choose which suppliers can receive funds.
            </p>
          </div>
          <div className="hidden rounded-full border border-[#dce7df] bg-white px-4 py-2 text-xs font-medium text-[#628273] sm:block">
            Owner-controlled payments
          </div>
        </div>
        <WalletChallenge>
          <section
            aria-labelledby="getting-started"
            className="mb-8 rounded-2xl border border-[#cbded2] bg-[#eaf2eb] p-5 sm:p-7"
          >
            <div className="max-w-2xl">
              <h2
                id="getting-started"
                className="text-lg font-semibold tracking-tight text-[#1e4438]"
              >
                Getting started
              </h2>
              <p className="mt-1 text-sm leading-6 text-[#48685a]">
                New to Guardian? Follow these steps once to prepare your testnet
                vault.
              </p>
            </div>
            <ol className="mt-5 grid gap-4 text-sm text-[#234b3c] sm:grid-cols-2 lg:grid-cols-4">
              <li>
                <strong className="block font-semibold">
                  1. Connect your wallet
                </strong>
                <span className="mt-1 block leading-5 text-[#597668]">
                  Use the account that owns your vault, then check its ME ID.
                </span>
              </li>
              <li>
                <strong className="block font-semibold">
                  2. Enable your agent
                </strong>
                <span className="mt-1 block leading-5 text-[#597668]">
                  If you haven&apos;t enrolled an agent, check your ME ID and
                  enable one to request payments.
                </span>
              </li>
              <li>
                <strong className="block font-semibold">
                  3. Set up your vault
                </strong>
                <span className="mt-1 block leading-5 text-[#597668]">
                  Set spending limits, add test funds, and approve a supplier.
                </span>
              </li>
              <li>
                <strong className="block font-semibold">
                  4. Make a payment
                </strong>
                <span className="mt-1 block leading-5 text-[#597668]">
                  Review the supplier and amount, then follow the decision.
                </span>
              </li>
            </ol>
          </section>
        </WalletChallenge>
      </div>
    </main>
  )
}
