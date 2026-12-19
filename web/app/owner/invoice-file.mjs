import {
  MAX_INVOICE_DOCUMENT_CHARACTERS,
  fitsInvoiceDocumentBudget,
} from "../../shared/proposal.mjs"

export const MAX_INVOICE_FILE_BYTES = 5 * 1024 * 1024
export const INVOICE_FILE_ACCEPT = ".pdf,.txt,application/pdf,text/plain"

const textExtensions = /\.(txt|text|md|csv)$/i

function cleanText(value) {
  return String(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function isPdf(file) {
  return file.type === "application/pdf" || /\.pdf$/i.test(file.name || "")
}

function isPlainText(file) {
  return (
    file.type === "text/plain" ||
    file.type === "text/csv" ||
    textExtensions.test(file.name || "")
  )
}

async function pdfText(file) {
  // Loaded only when a PDF is chosen, so the library stays out of the page
  // bundle for everyone else. The file is read in the browser and is never
  // uploaded; only the text extracted from it is sent for reading.
  const { extractText, getDocumentProxy } = await import("unpdf")
  const bytes = new Uint8Array(await file.arrayBuffer())
  try {
    const pdf = await getDocumentProxy(bytes)
    const { text } = await extractText(pdf, { mergePages: true })
    return Array.isArray(text) ? text.join("\n") : text
  } catch {
    throw new Error(
      "This PDF could not be opened. Check that the file is a valid, unlocked PDF."
    )
  }
}

// Turns an uploaded invoice into the plain text the model reads. Throws an
// Error whose message tells the person what to do next.
export async function readInvoiceFile(file) {
  if (!file) throw new Error("Choose an invoice file.")
  if (file.size === 0) throw new Error("This file is empty.")
  if (file.size > MAX_INVOICE_FILE_BYTES)
    throw new Error(
      "This file is larger than 5 MB. Upload the invoice page only."
    )

  let raw
  if (isPdf(file)) raw = await pdfText(file)
  else if (isPlainText(file)) raw = await file.text()
  else
    throw new Error(
      "Upload a PDF or a text (.txt) file. Other formats are not supported yet."
    )

  const text = cleanText(raw)
  if (text.length < 20)
    throw new Error(
      "No readable text was found. Scanned or photographed invoices are not supported yet. Upload a PDF with selectable text, or a .txt file."
    )
  if (!fitsInvoiceDocumentBudget(text))
    throw new Error(
      `This invoice has too much text for the model (${text.length.toLocaleString("en-US")} characters; the limit is about 3,000). Upload only the invoice page, without terms and conditions.`
    )
  return text
}

export { MAX_INVOICE_DOCUMENT_CHARACTERS }
