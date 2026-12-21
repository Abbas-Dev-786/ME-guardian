import Link from "next/link"
import { ArrowRight, CircleCheck, CircleX } from "lucide-react"
import { SiteHeader } from "@/components/site-header"
import { HexValue } from "@/app/verify/hex-value"
import reasonCodes from "@/shared/reason-codes.json" with { type: "json" }
import { PreviewMandates } from "./preview-mandates"
import {
  DECISIONS,
  PREVIEW_VAULT,
  RECORDED,
  SUPPLIER,
  formatMec,
  readVaultSnapshot,
} from "./vault-snapshot.mjs"

export const metadata = { title: "Owner console preview" }
export const dynamic = "force-dynamic"

const reasonText = (code) => {
  const item = reasonCodes.codes.find((c) => c.code === code)
  return item ? `Reason ${code}, ${item.name}: ${item.meaning}` : null
}

function Section({ id, title, children }) {
  return (
    <section aria-labelledby={id} className="mt-10">
      <h2 id={id} className="text-2xl font-semibold tracking-[-0.02em]">
        {title}
      </h2>
      <div className="mt-4">{children}</div>
    </section>
  )
}

function Row({ label, children }) {
  return (
    <>
      <dt className="text-[#68766e]">{label}</dt>
      <dd className="font-medium break-all text-[#23382e]">{children}</dd>
    </>
  )
}

export default async function OwnerPreviewPage() {
  const snap = await readVaultSnapshot()
  const live = snap.live
  const payout = live ? snap.payout : RECORDED.payout
  const perTx = live ? snap.perTxCap : RECORDED.perTxCap
  const caps = live
    ? `${formatMec(snap.perTxCap)} per payment, ${formatMec(snap.dailyCap)} per UTC day`
    : `${formatMec(RECORDED.perTxCap)} per payment (recorded)`

  return (
    <div className="min-h-screen bg-[#f6f7f3] text-[#172d28]">
      <SiteHeader />
      <main className="mx-auto max-w-[1000px] px-5 pt-10 pb-20 sm:px-10 sm:pt-14">
        <p
          role="note"
          className="rounded-xl border border-[#cfd9d0] bg-[#e6efe8] px-4 py-3 text-sm leading-6 font-medium text-[#214c40]"
        >
          Read-only preview of a real vault. Connect a wallet at{" "}
          <Link
            href="/owner"
            className="underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"
          >
            /owner
          </Link>{" "}
          to manage your own.
        </p>
        <h1 className="mt-8 text-4xl leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-5xl">
          Owner console preview
        </h1>
        <p className="mt-4 max-w-[60ch] text-lg leading-8 text-[#46605a]">
          This is the demo vault on chain 400, shown from public data only. No
          wallet or sign-in is used and nothing here can change the vault.
        </p>
        {!live && (
          <p
            role="status"
            className="mt-5 rounded-xl bg-[#fdf3d9] p-4 text-sm leading-6 text-[#6b4e0a]"
          >
            The chain could not be read just now. Values below come from
            evidence recorded on {RECORDED.recordedOn} and may be out of date.
            Balance is not shown.
          </p>
        )}

        <Section id="vault" title="Vault">
          <dl className="grid gap-x-5 gap-y-2 rounded-2xl bg-white p-5 text-sm ring-1 ring-[#dfe7df] sm:grid-cols-[10rem_minmax(0,1fr)]">
            <Row label="Vault address">
              <HexValue value={PREVIEW_VAULT} />
            </Row>
            <Row label="Owner">
              <HexValue value={live ? snap.owner : RECORDED.owner} />
            </Row>
            <Row label="Balance">
              {live ? formatMec(snap.balance) : "Unavailable"}
            </Row>
            <Row label="State">
              {live ? (snap.frozen ? "Frozen" : "Not frozen") : "Unavailable"}
            </Row>
            <Row label="Limits">{caps}</Row>
          </dl>
        </Section>

        <Section id="supplier" title="Approved supplier">
          <dl className="grid gap-x-5 gap-y-2 rounded-2xl bg-white p-5 text-sm ring-1 ring-[#dfe7df] sm:grid-cols-[10rem_minmax(0,1fr)]">
            <Row label="Supplier">{SUPPLIER.name}</Row>
            <Row label="Supplier ID">
              <HexValue value={SUPPLIER.id} />
            </Row>
            <Row label="Payout address">
              {payout ? (
                <HexValue value={payout} />
              ) : (
                "No active approval on chain"
              )}
            </Row>
            <Row label="Per-payment cap">{formatMec(perTx)}</Row>
          </dl>
          {live && (
            <p className="mt-2 text-sm text-[#46605a]">
              Read from the vault contract just now.
            </p>
          )}
        </Section>

        <Section id="mandates" title="Agent mandates">
          <PreviewMandates
            vault={PREVIEW_VAULT}
            caps={caps}
            recorded={RECORDED.mandates}
          />
          <p className="mt-3 text-sm text-[#46605a]">
            Limits are set per vault, so every mandate pays within the caps
            above. Enrolling and revoking agents needs the owner wallet.
          </p>
        </Section>

        <Section id="decisions" title="Recent decisions">
          <p className="mb-3 text-sm text-[#46605a]">
            Recorded runs on chain 400 ({RECORDED.recordedOn}). Open one to
            check it against the chain yourself.
          </p>
          <ul className="space-y-3">
            {DECISIONS.map((d) => (
              <li
                key={d.txHash}
                className="rounded-2xl bg-white p-5 ring-1 ring-[#dfe7df]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="mr-auto font-semibold text-[#20392b]">
                    {d.title}
                  </h3>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium ${d.executed ? "bg-[#d4ead2] text-[#1f4a2f]" : "bg-[#f8e5d7] text-[#6f4223]"}`}
                  >
                    {d.executed ? (
                      <CircleCheck aria-hidden="true" className="size-4" />
                    ) : (
                      <CircleX aria-hidden="true" className="size-4" />
                    )}
                    {d.executed ? "Executed" : "Denied"}
                  </span>
                </div>
                {!d.executed && d.reasonCode !== null && (
                  <p className="mt-2 text-sm text-[#55695f]">
                    {reasonText(d.reasonCode)}
                  </p>
                )}
                <Link
                  href={`/verify/decisions/${d.txHash}`}
                  className="mt-3 inline-flex min-h-6 items-center gap-2 text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"
                >
                  Open the on-chain record
                  <ArrowRight aria-hidden="true" className="size-4" />
                </Link>
              </li>
            ))}
          </ul>
        </Section>

        <p className="mt-12 text-sm text-[#46605a]">
          Want to manage a vault?{" "}
          <Link
            href="/owner"
            className="font-medium text-[#214c40] underline underline-offset-4"
          >
            Go to the owner console
          </Link>
          .
        </p>
      </main>
    </div>
  )
}
