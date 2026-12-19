"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"

const links = [
  { href: "/demo", label: "Demo" },
  { href: "/verify", label: "Verify" },
  { href: "/owner", label: "Owner console", short: "Owner" },
]

// Primary navigation shared by every page. The current section is marked for
// sighted users and for assistive technology.
export function SiteNav() {
  const pathname = usePathname() || "/"
  return (
    <nav aria-label="Main" className="flex items-center gap-1 sm:gap-2">
      {links.map(({ href, label, short }) => {
        const current = pathname === href || pathname.startsWith(`${href}/`)
        return (
          <Link
            key={href}
            href={href}
            aria-current={current ? "page" : undefined}
            className={`rounded-full px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#214c40] sm:px-4 ${
              current
                ? "bg-[#e4eee6] text-[#173a30]"
                : "text-[#4a6158] hover:bg-[#edf2ec] hover:text-[#173a30]"
            }`}
          >
            {short ? (
              <>
                <span aria-hidden="true" className="sm:hidden">
                  {short}
                </span>
                <span className="sr-only sm:not-sr-only">{label}</span>
              </>
            ) : (
              label
            )}
          </Link>
        )
      })}
    </nav>
  )
}
