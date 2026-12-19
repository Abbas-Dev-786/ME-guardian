"use client"

import { useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import demoExamples from "@/shared/demo-examples.json"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

export function ReceiptLookup() {
  const [hash, setHash] = useState("")
  const [error, setError] = useState("")
  const router = useRouter()

  function submit(event) {
    event.preventDefault()
    const value = hash.trim()
    if (!/^0x[0-9a-f]{64}$/i.test(value)) {
      setError(
        "That is not a full transaction hash. It starts with 0x and has 64 more characters."
      )
      return
    }
    setError("")
    router.push(`/verify/decisions/${value}`)
  }

  return (
    <div>
      <form onSubmit={submit} className="flex flex-col gap-3 sm:flex-row">
        <div className="min-w-0 flex-1">
          <label
            htmlFor="transaction-hash"
            className="mb-1.5 block text-sm font-medium text-[#27403a]"
          >
            Transaction hash
          </label>
          <Input
            id="transaction-hash"
            value={hash}
            onChange={(event) => setHash(event.target.value)}
            placeholder="0x followed by 64 characters"
            autoComplete="off"
            spellCheck={false}
            aria-describedby={error ? "transaction-hash-error" : undefined}
            aria-invalid={Boolean(error)}
            className="h-11 rounded-lg border-[#b9c8bf] bg-white font-mono text-sm text-[#172d28] placeholder:font-sans placeholder:text-[#5f736a]"
          />
        </div>
        <Button
          type="submit"
          className="h-11 rounded-lg bg-[#214c40] px-6 font-semibold text-white hover:bg-[#173a30] sm:self-end"
        >
          Check payment
        </Button>
      </form>
      {error && (
        <p
          id="transaction-hash-error"
          role="alert"
          className="mt-2 text-sm text-[#9b3d2a]"
        >
          {error}
        </p>
      )}
      <p className="mt-4 text-sm text-[#46605a]">
        Don&rsquo;t have one? Try a recorded run:
      </p>
      <ul className="mt-1 flex flex-wrap gap-x-5 gap-y-1">
        {demoExamples.scenarios.map((scenario) => (
          <li key={scenario.id}>
            <Link
              href={`/verify/decisions/${scenario.txHash}`}
              className="inline-flex min-h-6 items-center py-1 text-sm font-medium text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"
            >
              {scenario.title} ({scenario.outcome.toLowerCase()})
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}
