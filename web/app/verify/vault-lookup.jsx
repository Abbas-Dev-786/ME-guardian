"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { isAddress } from "viem"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { HexValue } from "./hex-value"
import { formatUnixTime } from "./mandate-view"

const AGENT_ID = /^[1-9][0-9]{0,77}$/
const VAULT_ERROR =
  "That is not a vault address. It starts with 0x and has 40 more characters."
const AGENT_ERROR =
  "An agent ID is a whole number such as 3. Leave it empty to list every agent."

const inputClass =
  "h-11 rounded-lg border-[#b9c8bf] bg-white font-mono text-sm text-[#172d28] placeholder:font-sans placeholder:text-[#5f736a]"
const notice = "rounded-xl p-4 text-sm leading-6"

function validVault(value) {
  return isAddress(value, { strict: false })
}

// Calls the public mandate list and turns every failure into a sentence that
// says what to do next.
async function fetchMandates(vault, signal) {
  let response
  try {
    response = await fetch(
      `/api/verify/vaults/${encodeURIComponent(vault)}/mandates`,
      { signal, cache: "no-store" }
    )
  } catch (error) {
    if (signal.aborted) throw error
    return {
      error:
        "The mandate list could not be reached. Check your connection and try again.",
    }
  }
  const body = await response.json().catch(() => null)
  if (response.ok && Array.isArray(body?.mandates)) return { data: body }
  if (response.status === 429)
    return {
      error:
        "Too many checks from your network. Wait a minute, then check again.",
    }
  if (response.status === 404)
    return {
      error:
        "This address is not a vault on this platform. Check that you pasted the vault address, not the owner or agent signer.",
    }
  return {
    error: "Mandate data is unavailable right now. Try again in a few minutes.",
  }
}

const AUTHORIZATION_LABEL = {
  Active: "Active",
  Revoked: "Revoked",
  Frozen: "Frozen",
  Quarantined: "Quarantined",
  Expired: "Expired",
  OwnerChanged: "Inactive: the vault owner has changed",
}

// The status badge of one mandate. `authorization` is the server's reading,
// with the same precedence as the single-mandate verifier (Revoked > Frozen >
// Quarantined > Expired > Active).
export function mandateStatus(mandate) {
  const label = AUTHORIZATION_LABEL[mandate.authorization]
  if (label) return label
  if (mandate.revoked) return "Revoked"
  if (mandate.expired) return "Expired"
  if (mandate.active) return "Active"
  return AUTHORIZATION_LABEL.OwnerChanged
}

const listedCanPay = (count) =>
  count === 1
    ? "1 listed mandate can pay now"
    : `${count} listed mandates can pay now`

// What the list says about who can pay from the vault, as `{ tone, text }`,
// or null when the list itself says enough. A definitive "no agent" or count
// is given only for a complete list: while the list is partial, an unlisted
// mandate may be active. A frozen vault refuses every payment, so that holds
// however much of the list was read.
export function whoCanPay(data) {
  const partial =
    data.complete === false ||
    data.truncated === true ||
    data.activeCountIsLowerBound === true
  const payable = (data.canPayNowCount ?? data.activeCount) || 0
  if (data.frozen === true)
    return {
      tone: "warning",
      text: "This vault is frozen: no agent can pay from it until the owner unfreezes it.",
    }
  if (partial)
    return {
      tone: "warning",
      text:
        payable > 0
          ? `Guardian cannot confirm yet which agents can pay from this vault: the list below is incomplete. ${listedCanPay(payable)}, and unlisted mandates may be active too.`
          : "Guardian cannot confirm yet whether any agent can pay from this vault: the list below is incomplete.",
    }
  if (data.activeCount === 0)
    return {
      tone: "calm",
      text: "No agent can pay from this vault right now: it has no active mandate.",
    }
  if (payable === 0)
    return {
      tone: "warning",
      text: "No agent can pay from this vault right now: the identity check of every active mandate is quarantined.",
    }
  return null
}

// The heading of the several-active-mandates warning, or null. While the list
// is partial, the count is a lower bound.
export function multipleActiveHeading(data) {
  if (!data.multipleActive) return null
  const lowerBound =
    data.activeCountIsLowerBound === true ||
    data.complete === false ||
    data.truncated === true
  return lowerBound
    ? `This vault has at least ${data.activeCount} active agent mandates.`
    : `This vault has ${data.activeCount} active agent mandates.`
}

// Lets anyone list the agent mandates of any vault. The vault and agent live in
// the URL (?vault=…&agent=…), so a result can be shared. The page remounts this
// component when the URL changes, which starts a new read.
export function VaultLookup({ vault = "", agent = "" }) {
  const router = useRouter()
  const startValid = Boolean(vault) && validVault(vault)
  const [vaultInput, setVaultInput] = useState(vault)
  const [agentInput, setAgentInput] = useState(agent)
  const [errors, setErrors] = useState(() => ({
    vault: vault && !startValid ? VAULT_ERROR : "",
    agent: agent && !AGENT_ID.test(agent) ? AGENT_ERROR : "",
  }))
  const [result, setResult] = useState(() =>
    startValid ? { loading: true } : null
  )
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!startValid) return
    const controller = new AbortController()
    fetchMandates(vault, controller.signal).then(setResult, () => {})
    return () => controller.abort()
  }, [vault, startValid, attempt])

  function checkAgain() {
    setResult({ loading: true })
    setAttempt((value) => value + 1)
  }

  function submit(event) {
    event.preventDefault()
    const nextVault = vaultInput.trim()
    const nextAgent = agentInput.trim()
    const nextErrors = {
      vault: validVault(nextVault) ? "" : VAULT_ERROR,
      agent: !nextAgent || AGENT_ID.test(nextAgent) ? "" : AGENT_ERROR,
    }
    setErrors(nextErrors)
    if (nextErrors.vault || nextErrors.agent) return
    if (nextVault === vault && nextAgent === agent) return checkAgain()
    const params = new URLSearchParams({ vault: nextVault })
    if (nextAgent) params.set("agent", nextAgent)
    router.push(`/verify?${params}`, { scroll: false })
  }

  const highlight = startValid && AGENT_ID.test(agent) ? agent : ""

  return (
    <section aria-labelledby="vault-lookup-heading">
      <h2
        id="vault-lookup-heading"
        className="text-2xl font-semibold tracking-[-0.02em]"
      >
        Which agents can pay from a vault?
      </h2>
      <p className="mt-2 mb-5 max-w-[60ch] text-[#46605a]">
        Paste a vault address to list every agent mandate enrolled for it. Add
        an agent ID to check that agent.
      </p>
      <form
        onSubmit={submit}
        noValidate
        className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto] sm:items-end"
      >
        <div className="min-w-0">
          <label
            htmlFor="vault-address"
            className="mb-1.5 block text-sm font-medium text-[#27403a]"
          >
            Vault address
          </label>
          <Input
            id="vault-address"
            value={vaultInput}
            onChange={(event) => setVaultInput(event.target.value)}
            placeholder="0x followed by 40 characters"
            autoComplete="off"
            spellCheck={false}
            aria-describedby={errors.vault ? "vault-address-error" : undefined}
            aria-invalid={Boolean(errors.vault)}
            className={inputClass}
          />
        </div>
        <div>
          <label
            htmlFor="agent-id"
            className="mb-1.5 block text-sm font-medium text-[#27403a]"
          >
            Agent ID (optional)
          </label>
          <Input
            id="agent-id"
            value={agentInput}
            onChange={(event) => setAgentInput(event.target.value)}
            placeholder="e.g. 3"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            aria-describedby={errors.agent ? "agent-id-error" : undefined}
            aria-invalid={Boolean(errors.agent)}
            className={inputClass}
          />
        </div>
        <Button
          type="submit"
          disabled={result?.loading}
          className="h-11 rounded-lg bg-[#214c40] px-6 font-semibold text-white hover:bg-[#173a30]"
        >
          Check vault
        </Button>
      </form>
      {errors.vault && (
        <p
          id="vault-address-error"
          role="alert"
          className="mt-2 text-sm text-[#9b3d2a]"
        >
          {errors.vault}
        </p>
      )}
      {errors.agent && (
        <p
          id="agent-id-error"
          role="alert"
          className="mt-2 text-sm text-[#9b3d2a]"
        >
          {errors.agent}
        </p>
      )}

      {(vault || agent) && (
        <p className="mt-3 text-sm">
          <Link
            href="/verify"
            scroll={false}
            className="font-medium text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"
          >
            Clear and show the demo agent
          </Link>
        </p>
      )}

      <div aria-live="polite" className="mt-6">
        {result?.loading && (
          <p role="status" className="text-sm text-[#46605a]">
            Reading the vault&rsquo;s mandates from the chain…
          </p>
        )}
        {result?.error && (
          <div className={`${notice} bg-[#f8e5d7] text-[#6f4223]`}>
            <p role="alert">{result.error}</p>
            <button
              type="button"
              onClick={checkAgain}
              className="mt-2 font-semibold underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"
            >
              Check again
            </button>
          </div>
        )}
        {result?.data && (
          <MandateList
            data={result.data}
            highlight={highlight}
            onCheckAgain={checkAgain}
          />
        )}
      </div>
    </section>
  )
}

export function MandateList({ data, highlight, onCheckAgain }) {
  const { mandates } = data
  const asked = highlight
    ? mandates.find((mandate) => mandate.agentId === highlight)
    : null
  const partial = data.complete === false || data.truncated === true
  const multipleHeading = multipleActiveHeading(data)
  const payStatus = whoCanPay(data)

  return (
    <div className="space-y-4">
      <dl className="grid gap-x-5 gap-y-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
        <dt className="text-[#68766e]">Vault</dt>
        <dd className="font-medium break-all text-[#23382e]">
          <HexValue value={data.vault} />
        </dd>
        <dt className="text-[#68766e]">Owner</dt>
        <dd className="font-medium break-all text-[#23382e]">
          <HexValue value={data.owner} />
        </dd>
        <dt className="text-[#68766e]">Read at block</dt>
        <dd className="font-medium text-[#23382e]">
          {data.checkedAt?.number ?? "Unavailable"}
        </dd>
      </dl>

      {multipleHeading && (
        <p
          role="alert"
          className={`${notice} border border-[#e6c98a] bg-[#fdf3d9] text-[#6b4e0a]`}
        >
          <strong className="font-semibold">{multipleHeading}</strong> Guardian
          will not sign or submit payments until the owner revokes all but one.
          A direct contract request from any active mandate can still pass until
          it is revoked.
        </p>
      )}
      {payStatus && (
        <p
          className={`${notice} ${payStatus.tone === "warning" ? "bg-[#fdf3d9] text-[#6b4e0a]" : "bg-[#f3f7f1] text-[#496251]"}`}
        >
          {payStatus.text}
        </p>
      )}
      {data.truncated === true && (
        <div className={`${notice} bg-[#fdf3d9] text-[#6b4e0a]`}>
          <p>
            The list is incomplete. This vault has more mandates than one check
            can show, so only the first {mandates.length} are listed.
          </p>
        </div>
      )}
      {data.complete === false && (
        <div className={`${notice} bg-[#fdf3d9] text-[#6b4e0a]`}>
          <p>
            {data.incompleteReason === "backup-cache"
              ? "The primary reader is unavailable. These cached agents were rechecked on the backup network, but other mandates may be missing. Check again when the primary reader recovers."
              : "The list is incomplete. Older enrollments are still being read from the chain, so some mandates may be missing. Check again in a moment."}
          </p>
          <button
            type="button"
            onClick={onCheckAgain}
            className="mt-2 font-semibold underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"
          >
            Check again
          </button>
        </div>
      )}
      {highlight && !asked && (
        <p className={`${notice} bg-[#f4ebe0] text-[#8a5a2a]`}>
          {partial
            ? `Agent ${highlight} is not in the list so far. The list is incomplete, so check again before concluding it has no mandate.`
            : `Agent ${highlight} has no mandate on this vault.`}
        </p>
      )}

      {mandates.length === 0 ? (
        !partial && (
          <p className="text-sm text-[#46605a]">
            No agent mandates are enrolled for this vault.
          </p>
        )
      ) : (
        <ul className="space-y-3">
          {mandates.map((mandate) => (
            <MandateItem
              key={mandate.agentId}
              mandate={mandate}
              highlighted={mandate.agentId === highlight}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

function MandateItem({ mandate, highlighted }) {
  const status = mandateStatus(mandate)
  const canPay = mandate.canPayNow ?? mandate.active
  return (
    <li
      aria-current={highlighted ? "true" : undefined}
      className={`rounded-2xl bg-white p-5 ring-1 ${highlighted ? "ring-2 ring-[#214c40]" : "ring-[#dfe7df]"}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto font-semibold text-[#20392b]">
          Agent {mandate.agentId}
          {highlighted && (
            <span className="ml-2 text-sm font-medium text-[#214c40]">
              (the agent you asked about)
            </span>
          )}
        </h3>
        {mandate.selectedByGuardian && (
          <Badge className="h-auto rounded-full border-0 bg-[#e6efe8] px-3 py-1 text-xs font-medium text-[#214c40]">
            Used by Guardian
          </Badge>
        )}
        <Badge
          className={`h-auto rounded-full border-0 px-3 py-1 text-xs font-medium ${canPay ? "bg-[#e3f1e5] text-[#27633c]" : "bg-[#f4ebe0] text-[#8a5a2a]"}`}
        >
          {status}
        </Badge>
      </div>
      <dl className="mt-3 grid gap-x-5 gap-y-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)]">
        <dt className="text-[#68766e]">Agent signer</dt>
        <dd className="font-medium break-all text-[#23382e]">
          <HexValue value={mandate.signer} />
        </dd>
        <dt className="text-[#68766e]">
          {mandate.expired ? "Expired" : "Expires"}
        </dt>
        <dd className="font-medium text-[#23382e]">
          {formatUnixTime(mandate.expiresAt)}
        </dd>
        <dt className="text-[#68766e]">Enrolled at block</dt>
        <dd className="font-medium text-[#23382e]">{mandate.enrolledBlock}</dd>
      </dl>
    </li>
  )
}
