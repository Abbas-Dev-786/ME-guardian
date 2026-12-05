import { WalletChallenge } from "./wallet-challenge"
import Link from "next/link"
import { ShieldCheck, ArrowUpRight } from "lucide-react"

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
              Your vault, in view.
            </h1>
            <p className="mt-3 max-w-xl text-sm leading-6 text-[#6a7e73]">
              Manage agent access, approved destinations, and payments from one
              place.
            </p>
          </div>
          <div className="hidden rounded-full border border-[#dce7df] bg-white px-4 py-2 text-xs font-medium text-[#628273] sm:block">
            Owner-controlled payments
          </div>
        </div>
        <WalletChallenge />
      </div>
    </main>
  )
}
