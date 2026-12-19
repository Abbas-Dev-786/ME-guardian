import { WalletChallenge } from "./wallet-challenge"
import { SiteHeader } from "@/components/site-header"

export const metadata = { title: "Owner console" }

const steps = [
  {
    title: "Connect your wallet",
    text: "Use the account that owns your vault. Guardian checks that it is linked to an ME ID, the identity that vouches for you.",
  },
  {
    title: "Set up your vault",
    text: "Add test funds, set spending limits and approve the suppliers your agent may pay.",
  },
  {
    title: "Enroll your agent",
    text: "Give an AI agent permission to request payments, then watch what the vault decides.",
  },
]

export default function OwnerPage() {
  return (
    <div className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <SiteHeader />
      <main className="mx-auto max-w-[1000px] px-5 pt-10 pb-20 sm:px-10 sm:pt-14">
        <h1 className="text-4xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-5xl">
          Owner console
        </h1>
        <p className="mt-4 max-w-[60ch] text-lg leading-8 text-[#46605a]">
          Set the rules your AI agent has to follow. The agent can only pay
          suppliers you approve, within the limits you set.
        </p>
        <div className="mt-9">
          <WalletChallenge>
            <section aria-labelledby="what-you-will-do">
              <h2
                id="what-you-will-do"
                className="text-xl font-semibold tracking-[-0.01em]"
              >
                What you will do here
              </h2>
              <ol className="mt-4 grid gap-6 sm:grid-cols-3">
                {steps.map((step, index) => (
                  <li key={step.title}>
                    <p className="font-semibold">
                      {index + 1}. {step.title}
                    </p>
                    <p className="mt-1 text-sm leading-6 text-[#46605a]">
                      {step.text}
                    </p>
                  </li>
                ))}
              </ol>
            </section>
          </WalletChallenge>
        </div>
      </main>
    </div>
  )
}
