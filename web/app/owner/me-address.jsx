"use client"

import { useState } from "react"
import { Check, Copy } from "lucide-react"
import { evmToMeAddress } from "@/shared/me-address.mjs"

// Shows the me1... form of the connected wallet's address, which is the
// address ME ID and other ME tools use. Same account, different encoding.
export function MeAddress({ address }) {
  const [copied, setCopied] = useState(false)
  let meAddress = ""
  try {
    meAddress = evmToMeAddress(address)
  } catch {
    return null
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(meAddress)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="mt-4 rounded-xl bg-[#f3f7f2] px-4 py-3">
      <p className="text-xs font-semibold text-[#61776c]">Your ME address</p>
      <div className="mt-1 flex flex-wrap items-center gap-3">
        <span className="font-mono text-sm break-all text-[#172d28]">
          {meAddress}
        </span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[#dce5dd] bg-white px-3 py-1.5 text-xs font-semibold text-[#315f4e] focus-visible:ring-2 focus-visible:ring-[#7eac91] focus-visible:outline-none"
        >
          {copied ? (
            <Check aria-hidden="true" className="size-3.5" />
          ) : (
            <Copy aria-hidden="true" className="size-3.5" />
          )}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <p className="mt-2 text-xs leading-5 text-[#597266]">
        This is the same account as {address.slice(0, 6)}�{address.slice(-4)},
        written in ME format. Use it where an ME tool asks for a me1 address.
      </p>
    </div>
  )
}
