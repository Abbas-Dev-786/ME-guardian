"use client"

import { useEffect, useState } from "react"
import { Card, CardContent } from "@/components/ui/card"
import { CheckCircle2, Circle } from "lucide-react"
import { ownerFetch } from "./selected-vault.mjs"

// Setup progress for the selected vault, read from chain state. Mount it with
// key={vault}.
export function OnboardingChecklist() {
  const [data, setData] = useState(null)

  useEffect(() => {
    let active = true
    const load = () =>
      ownerFetch("/api/owner/onboarding", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((body) => {
          if (active && body) setData(body)
        })
        .catch(() => {})
    load()
    window.addEventListener("guardian:mandate-updated", load)
    const timer = setInterval(load, 30000)
    return () => {
      active = false
      window.removeEventListener("guardian:mandate-updated", load)
      clearInterval(timer)
    }
  }, [])

  if (!data || data.next === null) return null
  return (
    <Card className="rounded-[1.5rem] border-[#cbded2] bg-[#eaf2eb] py-0">
      <CardContent className="p-5 sm:p-7">
        <h2 className="text-lg font-semibold tracking-tight text-[#1e4438]">
          Set up this vault
        </h2>
        {data.frozen && (
          <p className="mt-2 text-sm text-[#8c302b]">
            This vault is frozen. Unfreeze it in Vault and limits before making
            payments.
          </p>
        )}
        <ol className="mt-4 grid gap-2 text-sm sm:grid-cols-2">
          {data.steps.map((step) => (
            <li key={step.id} className="flex items-start gap-2">
              {step.done ? (
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[#397556]" />
              ) : (
                <Circle className="mt-0.5 size-4 shrink-0 text-[#8aa398]" />
              )}
              <span>
                {step.section && !step.done ? (
                  <a
                    href={`#${step.section}`}
                    className={
                      step.id === data.next
                        ? "font-semibold text-[#1e4438] underline underline-offset-4"
                        : "text-[#234b3c]"
                    }
                  >
                    {step.label}
                  </a>
                ) : (
                  <span
                    className={step.done ? "text-[#597668]" : "text-[#234b3c]"}
                  >
                    {step.label}
                  </span>
                )}
                {step.detail && (
                  <span className="block text-xs break-all text-[#6a7e73]">
                    {step.detail}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  )
}
