"use client"

import { useCallback, useEffect, useReducer, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  canStart,
  compareHint,
  hintExpired,
  initialState,
  isActive,
  liveMessage,
  reduce,
  resumePath,
  shouldPoll,
  signatureRequiredMessage,
  statuses,
} from "./me-pass-logic.mjs"

async function post(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    cache: "no-store",
  })
  const json = await response.json().catch(() => null)
  return { status: response.status, body: json }
}

// Optional account check. Rendered only when the server reports it is
// available. The result is a hint for choosing a wallet; it grants nothing.
export function MePassConnect({ walletAddress, association }) {
  const [available, setAvailable] = useState(false)
  const [state, dispatch] = useReducer(reduce, initialState)
  const [now, setNow] = useState(() => Date.now())
  const stateRef = useRef(state)
  useEffect(() => {
    stateRef.current = state
  })
  const mounted = useRef(true)
  const startLock = useRef(false)

  useEffect(() => {
    mounted.current = true
    let active = true
    fetch("/api/owner/challenges", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((config) => {
        if (active && config?.mePassAvailable === true) setAvailable(true)
      })
      .catch(() => {})
    return () => {
      active = false
      mounted.current = false
    }
  }, [])

  const start = useCallback(async () => {
    const resume = resumePath(window.location.pathname)
    if (!resume || startLock.current || !canStart(stateRef.current)) return
    startLock.current = true
    dispatch({ type: "start" })
    try {
      const { status, body } = await post("/api/me-pass/start", { resume })
      if (mounted.current) dispatch({ type: "started", status, body })
    } catch {
      if (mounted.current) dispatch({ type: "startFailed" })
    } finally {
      startLock.current = false
    }
  }, [])

  // Poll while waiting. Stops on any terminal state, cancel or unmount.
  const polling = shouldPoll(state)
  const pollMs = state.intervalMs
  useEffect(() => {
    if (!polling) return
    let stopped = false
    let timer
    const tick = async () => {
      try {
        const { status, body } = await post("/api/me-pass/status")
        if (!stopped)
          dispatch({ type: "polled", status, body, now: Date.now() })
      } catch {
        if (!stopped) dispatch({ type: "pollError" })
      }
      if (!stopped) timer = setTimeout(tick, pollMs)
    }
    timer = setTimeout(tick, pollMs)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [polling, pollMs])

  // ME Pass expiry drops only the hint.
  useEffect(() => {
    if (state.phase !== "authorized") return
    const id = setInterval(() => {
      setNow(Date.now())
      if (hintExpired(stateRef.current, Date.now()))
        dispatch({ type: "hintExpired" })
    }, 5000)
    return () => clearInterval(id)
  }, [state.phase])

  // Unmount: best-effort release of the server attempt, no state updates.
  useEffect(() => {
    return () => {
      if (isActive(stateRef.current)) {
        fetch("/api/me-pass/disconnect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          keepalive: true,
        }).catch(() => {})
      }
    }
  }, [])

  async function cancel() {
    dispatch({ type: "cancel" })
    try {
      await post("/api/me-pass/disconnect")
    } catch {
      // The local state is already cancelled; the server attempt expires.
    }
  }

  if (!available) return null

  const summary = statuses({
    state,
    walletAddress,
    association,
    now,
  })
  const comparison = compareHint(
    state.phase === "authorized" && !hintExpired(state, now)
      ? state.hint
      : null,
    walletAddress
  )
  const signature = signatureRequiredMessage(state, Boolean(walletAddress))

  return (
    <section
      aria-labelledby="me-pass-heading"
      className="mt-6 rounded-xl border border-[#dce5dd] bg-[#fbfcfa] p-4"
    >
      <h3 id="me-pass-heading" className="text-sm font-semibold">
        ME Pass (optional)
      </h3>
      <p className="mt-1 text-xs leading-5 text-[#597266]">
        Check which ME Pass account you use. This is only a hint for choosing
        the right wallet. It does not connect your wallet or approve anything.
      </p>
      <div className="mt-3 flex flex-wrap gap-3">
        {canStart(state) && (
          <Button
            type="button"
            variant="outline"
            className="h-10 rounded-xl px-4 text-sm"
            onClick={start}
          >
            Check account with ME Pass
          </Button>
        )}
        {state.phase === "starting" && (
          <Button type="button" disabled className="h-10 rounded-xl px-4">
            Starting...
          </Button>
        )}
        {isActive(state) && (
          <Button
            type="button"
            variant="outline"
            className="h-10 rounded-xl px-4 text-sm"
            onClick={cancel}
          >
            Cancel ME Pass check
          </Button>
        )}
        {state.phase === "authorized" && (
          <Button
            type="button"
            variant="outline"
            className="h-10 rounded-xl px-4 text-sm"
            onClick={cancel}
          >
            Clear ME Pass hint
          </Button>
        )}
        <span className="self-center text-xs text-[#597266]">
          Continue with wallet works at any time. Choose a wallet and connect
          above.
        </span>
      </div>
      {state.phase === "waiting" && state.launch && (
        <div className="mt-3 rounded-lg bg-[#f3f7f2] p-3 text-sm leading-6">
          <p>{state.launch.instructions}</p>
          {state.launch.kind === "link" && (
            <p className="mt-1">
              <a
                href={state.launch.value}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium break-all underline underline-offset-4"
              >
                Open ME Pass
              </a>
            </p>
          )}
          {state.launch.kind === "code" && (
            <p className="mt-1 font-mono break-all">{state.launch.value}</p>
          )}
        </div>
      )}
      {state.phase === "authorized" && state.hint && (
        <p className="mt-3 font-mono text-xs break-all text-[#172d28]">
          {state.hint.meAddress}
        </p>
      )}
      {comparison === "mismatch" && (
        <p
          role="alert"
          className="mt-3 rounded-lg bg-[#fff6e8] p-3 text-sm leading-6 text-[#7a5418]"
        >
          The connected wallet is not the ME Pass account you checked. Pick the
          wallet that matches, or continue with this wallet without ME Pass.
          Guardian never assumes two accounts belong to the same owner.
        </p>
      )}
      {signature && <p className="mt-3 text-sm text-[#506e5e]">{signature}</p>}
      <p aria-live="polite" className="mt-3 text-sm text-[#506e5e]">
        {liveMessage(state, comparison)}
      </p>
      <dl className="mt-3 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[11rem_1fr]">
        <dt className="text-[#68766e]">ME Pass account hint</dt>
        <dd>{summary.account}</dd>
        <dt className="text-[#68766e]">Wallet ownership</dt>
        <dd>{summary.wallet}</dd>
        <dt className="text-[#68766e]">ME ID association</dt>
        <dd>{summary.association}</dd>
      </dl>
    </section>
  )
}
