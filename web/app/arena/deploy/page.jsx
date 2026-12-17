import Link from "next/link"
import { ArenaDeployWizard } from "./wizard"

export const metadata = { title: "Arena deployment" }

export default function ArenaDeployPage() {
  return (
    <main className="min-h-screen bg-[#f3f6f3] text-[#1c352e]">
      <header className="border-b border-[#d9e3de] bg-white px-5 py-4 sm:px-8">
        <div className="mx-auto flex max-w-4xl items-center justify-between">
          <Link href="/arena" className="font-semibold">
            ME Guardian / Arena setup
          </Link>
          <span className="rounded-full border border-[#b9c9c0] px-3 py-1 text-xs">
            ME testnet only
          </span>
        </div>
      </header>
      <div className="mx-auto max-w-4xl space-y-6 px-5 py-8 sm:px-8">
        <section className="border-l-2 border-[#bd593d] bg-white p-5">
          <h1 className="text-2xl font-semibold">
            Deploy the separate arena vault
          </h1>
          <p className="mt-2 text-sm leading-6 text-[#60746a]">
            This uses the configured owner wallet to deploy a new identity
            registry, passport registry, and native MEC vault on ME testnet. It
            does not modify the existing vault or enable arena payments.
          </p>
        </section>
        <ArenaDeployWizard />
      </div>
    </main>
  )
}
