"use client"

import { useEffect, useState } from "react"
import { browserMandate } from "@/shared/browser-verify.mjs"
import { MandateSection } from "./mandate-view"

// Fallback for the agent-authorization card when the server could not read the
// chain. Reads the mandate from the visitor's browser and renders the same card.
export function BrowserMandate({ agentId, config }) {
  const [state, setState] = useState({ loading: true })

  useEffect(() => {
    let active = true
    browserMandate({ ...config, agentId })
      .then((mandate) => active && setState({ mandate }))
      .catch(
        () =>
          active &&
          setState({
            error:
              "Current mandate data is unavailable. Please try again later.",
          })
      )
    return () => {
      active = false
    }
  }, [agentId, config])

  const notice = state.mandate ? (
    <p className="mb-4 rounded-xl border border-[#dbe6dd] bg-[#eef4ec] p-3 text-xs leading-5 text-[#44515b]">
      Read directly from the chain in your browser, because the hosted reader is
      temporarily unable to reach the network.
    </p>
  ) : null

  return (
    <MandateSection
      mandate={state.mandate}
      error={state.error}
      loading={state.loading}
      notice={notice}
    />
  )
}
