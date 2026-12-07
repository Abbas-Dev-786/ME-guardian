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
      setError("Enter the full transaction hash: 0x followed by 64 characters.")
      return
    }
    setError("")
    router.push(`/verify/decisions/${value}`)
  }

  return (
    <form onSubmit={submit} className="mt-5 space-y-3">
      <label
        htmlFor="transaction-hash"
        className="block text-sm font-medium text-[#ecf5e9]"
      >
        Transaction hash
      </label>
      <Input
        id="transaction-hash"
        value={hash}
        onChange={(event) => setHash(event.target.value)}
        placeholder="Paste a transaction hash starting with 0x"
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
        Check payment
      </Button>
    </form>
  )
}
