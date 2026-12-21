"use client"

import { useId, useState } from "react"
import { FileText, Upload, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { INVOICE_FILE_ACCEPT } from "./invoice-file.mjs"

function size(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// Upload area for an invoice. The native file input stays in the page, so it
// is reachable by keyboard and screen readers; dragging a file onto the area
// is an addition on top of it.
export function InvoiceDropzone({
  file,
  characters,
  disabled,
  busy,
  proposalReady,
  error,
  message,
  status,
  scanned,
  onFile,
  onClear,
  onRead,
  pasteArea,
}) {
  const inputId = useId()
  const [dragging, setDragging] = useState(false)

  function pick(files) {
    const chosen = files?.[0]
    if (chosen) onFile(chosen)
  }

  return (
    <div className="space-y-3">
      <div>
        <p className="text-sm font-medium text-[#2a4234]">
          Invoice <span className="font-normal text-[#46605a]">(optional)</span>
        </p>
        <p className="mt-1 text-sm text-[#46605a]">
          Upload the invoice and the AI model fills in the amount and purpose.
          You review everything before the vault decides.
        </p>
      </div>

      {file || characters ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-[#cbdacd] bg-[#f4f8f2] p-4">
          <FileText
            aria-hidden="true"
            className="size-5 shrink-0 text-[#315f4e]"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-[#1d382b]">
              {file?.name || "Invoice text"}
            </p>
            <p className="text-xs text-[#46605a]">
              {file ? `${size(file.size)} · ` : ""}
              {characters.toLocaleString("en-US")} characters read
              {scanned ? " from a scan" : ""}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              onClick={onRead}
              disabled={disabled || busy}
              className="h-10 rounded-lg bg-[#214c40] px-4 text-sm text-white hover:bg-[#173a30]"
            >
              {busy
                ? "Reading invoice…"
                : proposalReady
                  ? "Read again"
                  : "Read invoice"}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={onClear}
              disabled={disabled || busy}
              className="h-10 rounded-lg border-[#b9c8bf] bg-white px-3 text-sm text-[#294b38]"
              aria-label="Remove invoice"
            >
              <X aria-hidden="true" className="size-4" /> Remove
            </Button>
          </div>
        </div>
      ) : (
        <label
          htmlFor={inputId}
          onDragOver={(event) => {
            event.preventDefault()
            if (!disabled) setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            if (!disabled) pick(event.dataTransfer.files)
          }}
          className={`flex cursor-pointer flex-col items-center gap-2 rounded-xl border-2 border-dashed px-5 py-8 text-center transition-colors focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#214c40] ${
            disabled
              ? "cursor-not-allowed border-[#d5ded6] bg-[#f6f7f3] text-[#6b7d72]"
              : dragging
                ? "border-[#214c40] bg-[#e4eee6]"
                : "border-[#b9c8bf] bg-white hover:border-[#214c40] hover:bg-[#f4f8f2]"
          }`}
        >
          <Upload aria-hidden="true" className="size-6 text-[#315f4e]" />
          <span className="text-sm font-semibold text-[#1d382b]">
            Choose an invoice or drop it here
          </span>
          <span className="text-xs text-[#46605a]">
            PDF, photo (JPG, PNG, WebP) or .txt file. Scans are read for you. Up
            to 10 MB.
          </span>
          <input
            id={inputId}
            type="file"
            accept={INVOICE_FILE_ACCEPT}
            disabled={disabled}
            className="sr-only"
            onChange={(event) => {
              pick(event.target.files)
              event.target.value = ""
            }}
          />
        </label>
      )}

      <p className="text-xs text-[#46605a]">
        The invoice file stays in your browser. Extracted text is sent to
        Guardian and its configured AI provider. The editable draft stays in
        this tab for up to 24 hours and is removed when the tab closes.
      </p>
      <p className="text-xs text-[#46605a]">
        The model request accepts up to 3,500 encoded bytes, usually fewer than
        3,500 characters. Long invoices may need to be shortened to the invoice
        pages.
      </p>
      {status && (
        <p role="status" className="text-sm text-[#2f5d41]">
          {status}
        </p>
      )}
      {scanned && !busy && (
        <p className="text-sm text-[#6f4223]">
          Scans can contain mistakes. Check the payout address and the amount,
          and open &ldquo;View or edit the text we read&rdquo; to correct
          anything the scan got wrong.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-[#9b3d2a]">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-[#2f5d41]">
          {message}
        </p>
      )}
      {pasteArea}
    </div>
  )
}
