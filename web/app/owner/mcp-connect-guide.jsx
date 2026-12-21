"use client"

import { useState, useSyncExternalStore } from "react"
import { Check, Copy, Terminal } from "lucide-react"
import { mcpGuideCommands } from "./mcp-connect-guide.mjs"

function CommandBlock({ label, text }) {
  const [copied, setCopied] = useState(false)

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="mt-2 flex items-start gap-2 rounded-lg bg-[#f3f7f2] px-3 py-2">
      <pre
        aria-label={label}
        className="min-w-0 flex-1 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-[#172d28]"
      >
        {text}
      </pre>
      <button
        type="button"
        onClick={copy}
        aria-label={`Copy: ${label}`}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[#dce5dd] bg-white px-2 py-1 text-xs font-semibold text-[#315f4e] focus-visible:ring-2 focus-visible:ring-[#7eac91] focus-visible:outline-none"
      >
        {copied ? (
          <Check aria-hidden="true" className="size-3.5" />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" />
        )}
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  )
}

// How an owner connects a coding agent through the Guardian MCP. Static help:
// it reads nothing from the vault and starts nothing. Approving a device
// happens on /connect/mcp, never here.
const subscribeToNothing = () => () => {}
const readOrigin = () => window.location.origin
const readServerOrigin = () => ""

export function McpConnectGuide() {
  // The page origin never changes while the tab is open. It is empty during
  // server rendering, which makes the commands default to production.
  const origin = useSyncExternalStore(
    subscribeToNothing,
    readOrigin,
    readServerOrigin
  )
  const commands = mcpGuideCommands(origin)

  return (
    <section
      aria-labelledby="mcp-guide-title"
      className="mt-5 rounded-xl border border-[#d6e3d9] bg-[#fbfcfa] p-4 text-sm leading-6 text-[#4f665a]"
    >
      <h3
        id="mcp-guide-title"
        className="flex items-center gap-2 text-base font-semibold text-[#172d28]"
      >
        <Terminal aria-hidden="true" className="size-4" />
        Connect a coding agent (MCP)
      </h3>
      <p className="mt-1">
        Let Codex, Cursor, Kiro or Claude Code request payments through this
        vault. You paste no keys or tokens. The agent keeps its own signing key
        on its computer, and you approve every device here.
      </p>

      <ol className="mt-3 list-decimal space-y-4 pl-5">
        <li>
          <strong className="text-[#172d28]">
            Add Guardian to your agent.
          </strong>{" "}
          Run this on the computer where the agent runs. It shows exactly what
          it would change and writes nothing until you add <code>--yes</code>.
          <CommandBlock label="Preview the install" text={commands.install} />
          <CommandBlock
            label="Write the configuration"
            text={commands.installConfirm}
          />
          <p className="mt-2">For Claude Code, run this once instead:</p>
          <CommandBlock label="Claude Code" text={commands.claudeCode} />
          <details className="mt-2">
            <summary className="cursor-pointer font-medium text-[#315f4e]">
              Or add it by hand
            </summary>
            <CommandBlock label="MCP configuration" text={commands.config} />
            <p className="mt-1">
              Cursor also wants <code>&quot;type&quot;: &quot;stdio&quot;</code>{" "}
              on this entry.
            </p>
          </details>
        </li>
        <li>
          <strong className="text-[#172d28]">Sign in.</strong> Ask your agent to{" "}
          <em>&ldquo;Connect Guardian&rdquo;</em>, or run this in a terminal. It
          prints a link, a pairing code and the agent&rsquo;s signer address.
          <CommandBlock label="Sign in" text={commands.login} />
          <p className="mt-2">
            It asks for read-only access by default. Add proposals and payments
            only when the agent needs them:
          </p>
          <CommandBlock
            label="Sign in with payments"
            text={commands.loginPayments}
          />
        </li>
        <li>
          <strong className="text-[#172d28]">Approve it here.</strong> Open the
          link (it goes to <code>/connect/mcp</code>), check that the code and
          signer match what your agent showed, choose this vault, and approve
          the permissions and how long they last. If the signer is not yet an
          agent on this vault, the page walks you through enrolling it.
        </li>
        <li>
          <strong className="text-[#172d28]">Work from your agent.</strong> Go
          back to the same conversation and ask{" "}
          <em>&ldquo;Which vault am I connected to?&rdquo;</em>. Then ask it to
          read an invoice and pay it. The vault, not the agent, decides each
          payment, and a refusal is recorded on chain.
        </li>
        <li>
          <strong className="text-[#172d28]">Disconnect any time.</strong> Ask
          the agent to disconnect Guardian, or run this. You can also revoke an
          installation in the list below. Neither removes the agent&rsquo;s
          on-chain mandate. Revoke the mandate in the list above for that.
          <CommandBlock label="Disconnect" text={commands.logout} />
        </li>
      </ol>
      <p className="mt-3 text-xs text-[#6a7e73]">
        Testnet only. Package: <code>{commands.install.split(" ")[2]}</code> on
        npm.
      </p>
    </section>
  )
}
