import Link from "next/link"
import { ShieldCheck } from "lucide-react"
import { SiteNav } from "@/components/site-nav"

// One header for the whole app so a visitor always knows where they are and
// where else they can go.
export function SiteHeader({ width = "max-w-[1200px]" }) {
  return (
    <header className="border-b border-[#dce3dc] bg-[#f6f7f3]">
      <div
        className={`mx-auto flex h-16 items-center justify-between gap-3 px-5 sm:px-10 ${width}`}
      >
        <Link
          href="/"
          className="flex items-center gap-2.5 text-lg font-semibold tracking-tight text-[#172d28] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"
        >
          <span className="grid size-8 place-items-center rounded-lg bg-[#214c40] text-white">
            <ShieldCheck aria-hidden="true" className="size-4.5" />
          </span>
          <span>guardian</span>
        </Link>
        <SiteNav />
      </div>
    </header>
  )
}
