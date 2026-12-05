"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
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
      setError("Enter a 32-byte transaction hash.")
      return
    }
    setError("")
    router.push(`/verify/decisions/${value}`)
  }

  return (
    <form onSubmit={submit} className="mt-5 space-y-3">
      <label htmlFor="transaction-hash" className="sr-only">
        Transaction hash
      </label>
      <Input
        id="transaction-hash"
        value={hash}
        onChange={(event) => setHash(event.target.value)}
        placeholder="0x transaction hash"
        autoComplete="off"
        spellCheck={false}
        aria-describedby={error ? "transaction-hash-error" : undefined}
        aria-invalid={Boolean(error)}
        className="h-11 rounded-lg border-[#667e69] bg-[#f9fbf7] text-sm text-[#20352b] placeholder:text-[#7b8d7e]"
      />
      {error && (
        <p
          id="transaction-hash-error"
          role="alert"
          className="text-xs text-[#ffcfbd]"
        >
          {error}
        </p>
      )}
      <Button
        type="submit"
        className="h-11 w-full rounded-lg bg-[#d8e9cf] font-medium text-[#254532] hover:bg-[#c3ddb9]"
      >
        View payment decision
      </Button>
    </form>
  )
}
