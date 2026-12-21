import { CircleHelp, Fingerprint } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { HexValue } from "./hex-value"

export function formatUnixTime(value) {
  const date = new Date(Number(value) * 1000)
  return Number.isFinite(date.getTime())
    ? `${date.toISOString().replace("T", " ").replace(".000Z", " UTC")}`
    : "Unavailable"
}

function Detail({ label, children }) {
  return (
    <div className="grid gap-1 border-b border-[#e8ece7] py-4 last:border-0 sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-5">
      <dt className="text-sm text-[#68766e]">{label}</dt>
      <dd className="text-sm leading-6 font-medium break-all text-[#23382e]">
        {children}
      </dd>
    </div>
  )
}

// Renders the agent-authorization section from either the server read or the
// browser fallback. Pass a mandate, or an error string, or neither (loading).
export function MandateSection({ mandate, error, loading, notice }) {
  const active = mandate?.authorization === "Active"
  return (
    <section aria-labelledby="mandate-heading">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2
            id="mandate-heading"
            className="text-2xl font-semibold tracking-[-0.02em]"
          >
            Is the agent authorized right now?
          </h2>
        </div>
        {mandate && (
          <Badge
            className={`h-auto rounded-full border-0 px-3 py-1.5 text-xs font-medium ${active ? "bg-[#e3f1e5] text-[#27633c]" : "bg-[#f4ebe0] text-[#8a5a2a]"}`}
          >
            {mandate.authorization}
          </Badge>
        )}
      </div>
      {notice}
      {mandate?.readSource === "backup" && (
        <p role="status" className="mb-4 text-sm text-[#66737D]">
          Read from the backup network because the primary reader is
          unavailable.
        </p>
      )}
      {mandate ? (
        <Card className="rounded-2xl bg-white py-0 shadow-[0_12px_40px_rgba(31,55,39,0.04)] ring-[#dfe7df]">
          <CardContent className="p-5 sm:p-7">
            <div className="flex items-start gap-4 border-b border-[#e8ece7] pb-6">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-[#eaf1e9] text-[#3f7151]">
                <Fingerprint aria-hidden="true" className="size-5" />
              </div>
              <div>
                <p className="font-medium text-[#20392b]">
                  {mandate.observation?.label ||
                    "Identity check details are unavailable"}
                </p>
                {mandate.observation && (
                  <p className="mt-1 text-sm font-medium text-[#496251]">
                    {mandate.observation.assurance}
                  </p>
                )}
                <p className="mt-1 text-sm leading-6 text-[#6c7a70]">
                  {mandate.observation
                    ? "This is a historical check by Guardian, a trusted attester. It does not establish whether the association is still current."
                    : "Guardian could not find a matching identity observation for this mandate."}
                </p>
              </div>
            </div>
            <div className="mt-5 rounded-xl bg-[#f3f7f1] px-4 py-4 text-sm leading-6 text-[#496251]">
              <p className="font-medium text-[#284a35]">
                {active
                  ? "The agent's authorization is active."
                  : `The agent's authorization is ${mandate.authorization.toLowerCase()}.`}
              </p>
              <p className="mt-1">
                The enrollment attestation is a separate, time-limited record
                used when the agent was enrolled. Its expiry alone does not end
                an existing mandate.
              </p>
            </div>
            <dl>
              <Detail label="Current agent authorization">
                {mandate.authorization}
              </Detail>
              <Detail label="Mandate expires">
                {formatUnixTime(mandate.mandateExpiresAt)}
              </Detail>
              <Detail label="ME ID checked at enrollment">
                {mandate.observation?.checkedAt || "Unavailable"}
              </Detail>
              <Detail label="Enrollment attestation (one-time)">
                {mandate.enrollment.revoked
                  ? "Revoked"
                  : mandate.enrollment.expired
                    ? "Used at enrollment; its one-hour window has ended"
                    : "Within its validity period"}
                {" · "}
                {mandate.enrollment.expired ? "ended" : "expires"}{" "}
                {formatUnixTime(mandate.enrollment.expiresAt)}
              </Detail>
              <Detail label="Attestation issuer">
                <HexValue value={mandate.enrollment.issuerId} /> · epoch{" "}
                {mandate.enrollment.epoch}
              </Detail>
              <Detail label="Owner">
                <HexValue value={mandate.owner} />
              </Detail>
              <Detail label="Agent signer">
                <HexValue value={mandate.agentSigner} />
              </Detail>
              <Detail label="Vault">
                <HexValue value={mandate.vault} />
              </Detail>
              <Detail label="Source block">
                {mandate.source.blockNumber} ·{" "}
                <HexValue value={mandate.source.blockHash} />
              </Detail>
            </dl>
          </CardContent>
        </Card>
      ) : (
        <Card className="rounded-2xl bg-white py-0 ring-[#dfe7df]">
          <CardContent className="flex items-start gap-3 p-6 text-sm leading-6 text-[#68776c]">
            <CircleHelp
              aria-hidden="true"
              className="mt-0.5 size-5 shrink-0 text-[#9a744e]"
            />
            <p role="status">
              {loading
                ? "Reading the agent's authorization from the chain in your browser…"
                : error}
            </p>
          </CardContent>
        </Card>
      )}
    </section>
  )
}
