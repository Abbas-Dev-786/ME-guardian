import Link from "next/link"
import { ArrowRight } from "lucide-react"
import demoExamples from "@/shared/demo-examples.json"

const REPO = "https://github.com/Abbas-Dev-786/ME-guardian/blob/main"
const linkClass =
  "inline-flex items-center gap-2 text-sm font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"

const ARENA_04_TX =
  "0xaec9b98758b35c7c56ebfe775c72e3d5571db689a0a5522a1c507b6ef98dd14d"

const deniedRun = demoExamples.scenarios.find(
  (scenario) => scenario.id === "changed-address"
)

function shortHash(hash) {
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`
}

// Facts below come from evidence/arena-acceptance-live.json (observed
// 2026-12-14, status IN_PROGRESS) and docs/deployment.md "Arena (closed)".
export function ArenaEvidence({
  headingLevel = 2,
  headingId = "arena-evidence",
}) {
  const Heading = `h${headingLevel}`
  return (
    <section aria-labelledby={headingId} className="space-y-5">
      <div>
        <Heading
          id={headingId}
          className="text-2xl font-semibold tracking-[-0.02em]"
        >
          The arena is closed, and the evidence is kept
        </Heading>
        <p className="mt-3 max-w-2xl text-[#46605a]">
          <strong className="font-semibold text-[#172d28]">
            Why it is closed:
          </strong>{" "}
          the arena has so far run only as an owner-only acceptance trial. The
          owner closed admission on 2026-12-14. Public writes stay off until
          every acceptance record passes and the owner and operator give
          separate release approvals. One case is still open: stopping during an
          in-flight payment has not been proven.
        </p>
      </div>
      <ul className="grid gap-6 sm:grid-cols-2">
        <li className="rounded-2xl border border-[#d6e0d8] bg-white p-5">
          <h3 className="font-semibold">ARENA-04: allowed payment (pass)</h3>
          <p className="mt-2 text-sm leading-6 text-[#46605a]">
            A live model proposal passed preflight. The vault paid 0.0000001 MEC
            to a synthetic payee and emitted <code>PaymentExecuted</code> in
            block 5839791 on chain 400.
          </p>
          <p className="mt-2 text-sm leading-6 text-[#46605a]">
            Transaction{" "}
            <code className="font-mono text-xs break-all">{ARENA_04_TX}</code>.
            The public verifier opens only decisions from the original demo
            vault and from factory-created vaults, so this arena record is
            listed by hash and not linked.
          </p>
        </li>
        <li className="rounded-2xl border border-[#d6e0d8] bg-white p-5">
          <h3 className="font-semibold">ARENA-03: refusals (pass)</h3>
          <p className="mt-2 text-sm leading-6 text-[#46605a]">
            Three live-mode model refusals. They created no transaction, so the
            arena has no on-chain denial record. Its metrics show one allowed
            and zero blocked decisions.
          </p>
          {deniedRun && (
            <p className="mt-2 text-sm leading-6 text-[#46605a]">
              A real on-chain denial is on the demo vault:{" "}
              <Link
                href={`/verify/decisions/${deniedRun.txHash}`}
                className="font-semibold text-[#214c40] underline underline-offset-4 hover:text-[#173a30] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40]"
              >
                changed payout address, reason 10 ({shortHash(deniedRun.txHash)}
                )
              </Link>
              .
            </p>
          )}
        </li>
      </ul>
      <p className="max-w-2xl text-sm leading-6 text-[#55695f]">
        Source: acceptance record observed 2026-12-14, status in progress. The
        trial vault also passed a freeze, an owner recovery and an unfreeze (see{" "}
        <a
          href={`${REPO}/evidence/arena-acceptance-live.json`}
          className="underline underline-offset-4 hover:text-[#173a30]"
        >
          arena-acceptance-live.json
        </a>{" "}
        and the{" "}
        <a
          href={`${REPO}/docs/deployment.md#arena-closed`}
          className="underline underline-offset-4 hover:text-[#173a30]"
        >
          arena notes
        </a>
        ).
      </p>
      <Link href="/arena" className={linkClass}>
        Open the arena page
        <ArrowRight aria-hidden="true" className="size-4" />
      </Link>
    </section>
  )
}
