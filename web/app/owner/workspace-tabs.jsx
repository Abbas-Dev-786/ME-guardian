"use client"

import { useEffect, useRef, useState } from "react"

// Shows one owner task at a time. Every panel stays mounted (only hidden), so
// the consoles inside keep their drafts and polling when the owner switches
// tabs. Anchor links such as #vault or #agent open the tab that contains them,
// and the setup checklist can ask for a tab by dispatching
// "guardian:open-section" with the section id.
export function WorkspaceTabs({ tabs, initial }) {
  const [active, setActive] = useState(initial || tabs[0].id)
  const latest = useRef(tabs)
  const buttons = useRef({})

  useEffect(() => {
    latest.current = tabs
  })

  useEffect(() => {
    function open(sectionId, scroll) {
      const target = latest.current.find(
        (tab) => tab.id === sectionId || tab.anchors?.includes(sectionId)
      )
      if (!target) return
      setActive(target.id)
      if (scroll)
        requestAnimationFrame(() =>
          document
            .getElementById(sectionId)
            ?.scrollIntoView({ block: "start", behavior: "auto" })
        )
    }
    function fromHash() {
      const id = window.location.hash.slice(1)
      if (id) open(id, true)
    }
    function fromEvent(event) {
      if (typeof event.detail === "string") open(event.detail, false)
    }
    fromHash()
    window.addEventListener("hashchange", fromHash)
    window.addEventListener("guardian:open-section", fromEvent)
    return () => {
      window.removeEventListener("hashchange", fromHash)
      window.removeEventListener("guardian:open-section", fromEvent)
    }
  }, [])

  function choose(id) {
    setActive(id)
    if (window.location.hash)
      window.history.replaceState(
        null,
        "",
        window.location.pathname + window.location.search
      )
  }

  function onKeyDown(event, index) {
    const last = tabs.length - 1
    let next = null
    if (event.key === "ArrowRight") next = index === last ? 0 : index + 1
    else if (event.key === "ArrowLeft") next = index === 0 ? last : index - 1
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = last
    if (next === null) return
    event.preventDefault()
    choose(tabs[next].id)
    buttons.current[tabs[next].id]?.focus()
  }

  const current = tabs.find((tab) => tab.id === active) || tabs[0]

  return (
    <div>
      <div
        role="tablist"
        aria-label="Owner tasks"
        className="flex gap-1 overflow-x-auto border-b border-[#d5ded6]"
      >
        {tabs.map((tab, index) => {
          const selected = tab.id === current.id
          return (
            <button
              key={tab.id}
              ref={(node) => {
                buttons.current[tab.id] = node
              }}
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => choose(tab.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={`-mb-px min-h-11 shrink-0 border-b-2 px-4 text-sm font-semibold whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#214c40] ${
                selected
                  ? "border-[#214c40] text-[#173a30]"
                  : "border-transparent text-[#4a6158] hover:text-[#173a30]"
              }`}
            >
              {tab.label}
            </button>
          )
        })}
      </div>
      <p className="mt-4 text-sm text-[#46605a]">{current.hint}</p>
      <div className="mt-6">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            role="tabpanel"
            id={`panel-${tab.id}`}
            aria-labelledby={`tab-${tab.id}`}
            hidden={tab.id !== current.id}
            tabIndex={0}
            className="space-y-7 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#214c40]"
          >
            {tab.content}
          </div>
        ))}
      </div>
    </div>
  )
}
