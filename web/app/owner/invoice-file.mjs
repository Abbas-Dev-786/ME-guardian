import { fitsInvoiceDocumentBudget } from "../../shared/proposal.mjs"

export const MAX_INVOICE_FILE_BYTES = 10 * 1024 * 1024
export const INVOICE_FILE_ACCEPT =
  ".pdf,.txt,.png,.jpg,.jpeg,.webp,application/pdf,text/plain,image/png,image/jpeg,image/webp"

// Scans: read at most this many pages, at this width, and refuse results the
// reader itself is not confident about.
const MAX_SCAN_PAGES = 3
const SCAN_PAGE_WIDTH = 1800
const MAX_IMAGE_SIDE = 2400
const TARGET_IMAGE_WIDTH = 1800
const MIN_CONFIDENCE = 50
const MIN_TEXT_CHARACTERS = 20

const textExtensions = /\.(txt|text|md|csv)$/i
const imageExtensions = /\.(png|jpe?g|webp)$/i
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"])

function cleanText(value) {
  return String(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

// A PDF or a scan may wrap a long 0x value onto the next line, for example a
// 64-digit supplier ID printed as 58 digits, a line break, then 6 digits. The
// two parts are joined back only when the first part is 0x and hex that is not
// already 40 or 64 digits long, the next line starts with hex that ends at a
// word boundary, and together they make exactly 40 or 64 hex digits. A complete
// address is never extended, and nothing is joined across a blank line.
const WRAPPED_HEX =
  /(?<![0-9A-Za-z_])(0[xX])([0-9a-fA-F]+) ?\n ?([0-9a-fA-F]+)(?![0-9A-Za-z_])/g
const FULL_HEX_LENGTHS = new Set([40, 64])

export function joinWrappedHex(text) {
  return String(text).replace(WRAPPED_HEX, (match, prefix, head, tail) =>
    !FULL_HEX_LENGTHS.has(head.length) &&
    FULL_HEX_LENGTHS.has(head.length + tail.length)
      ? `${prefix}${head}${tail}`
      : match
  )
}

const isPdf = (file) =>
  file.type === "application/pdf" || /\.pdf$/i.test(file.name || "")
const isImage = (file) =>
  imageTypes.has(file.type) || imageExtensions.test(file.name || "")
const isPlainText = (file) =>
  file.type === "text/plain" ||
  file.type === "text/csv" ||
  textExtensions.test(file.name || "")

async function openPdf(file) {
  // Loaded only when a PDF is chosen, so the library stays out of the page
  // bundle for everyone else. The file is read in the browser and is never
  // uploaded.
  const { getDocumentProxy } = await import("unpdf")
  try {
    return await getDocumentProxy(new Uint8Array(await file.arrayBuffer()))
  } catch {
    throw new Error(
      "This PDF could not be opened. Check that the file is a valid, unlocked PDF."
    )
  }
}

async function pdfText(pdf) {
  const { extractText } = await import("unpdf")
  const { text } = await extractText(pdf, { mergePages: false })
  return Array.isArray(text) ? text : [text]
}

// A photo is drawn onto a canvas first. That applies the photo's rotation,
// keeps the picture to a size the reader handles quickly, and lifts contrast.
async function imageToCanvas(file) {
  let bitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error(
      "This image could not be opened. Try a JPG or PNG photo of the invoice."
    )
  }
  // Small photos are enlarged (up to twice) because the reader is far more
  // accurate on larger letters; very large ones are shrunk to keep it fast.
  const scale = Math.min(
    2,
    MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height),
    Math.max(1, TARGET_IMAGE_WIDTH / bitmap.width)
  )
  const canvas = document.createElement("canvas")
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  const context = canvas.getContext("2d")
  context.fillStyle = "#fff"
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.imageSmoothingQuality = "high"
  context.filter = "grayscale(1) contrast(1.3)"
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close?.()
  return canvas
}

// Reads text out of pictures with Tesseract, inside the browser. The worker,
// the WebAssembly core and the English model are served from this app's own
// /ocr folder, so nothing is fetched from a third party.
// A wallet address is easy for a general reader to get wrong: it splits the
// token, or reads 8 as S. After the normal pass, the part of any line that
// starts like an address is read again with the alphabet limited to hex digits.
// The new reading replaces the old one only when it is exactly 40 hex
// characters; otherwise the first reading is kept.
const ADDRESS_START = /^[0Oo][xX]/
const HEX_ALPHABET = "0123456789abcdefABCDEFxX"

async function rereadAddresses(worker, image, data) {
  let text = data.text || ""
  const lines = (data.blocks || []).flatMap((block) =>
    (block.paragraphs || []).flatMap((paragraph) => paragraph.lines || [])
  )
  const candidates = []
  for (const line of lines) {
    // The reader may split an address into several words, so judge the whole
    // rest of the line, not just the first word.
    const words = line.words || []
    const start = words.findIndex(
      (word, index) =>
        ADDRESS_START.test(word.text) &&
        words
          .slice(index)
          .map((item) => item.text)
          .join("").length >= 38
    )
    if (start >= 0) candidates.push({ line, start })
  }
  if (candidates.length === 0) return text

  await worker.setParameters({
    tessedit_char_whitelist: HEX_ALPHABET,
    tessedit_pageseg_mode: "7",
  })
  try {
    for (const { line, start } of candidates) {
      const words = line.words.slice(start)
      const left = Math.min(...words.map((word) => word.bbox.x0))
      const right = Math.max(...words.map((word) => word.bbox.x1))
      const pad = 8
      const { data: again } = await worker.recognize(image, {
        rectangle: {
          left: Math.max(0, left - pad),
          top: Math.max(0, line.bbox.y0 - pad),
          width: right - left + pad * 2,
          height: line.bbox.y1 - line.bbox.y0 + pad * 2,
        },
      })
      const body = again.text.replace(/\s+/g, "").replace(/^[0Oo][xX]/, "")
      if (!/^[0-9a-fA-F]{40}$/.test(body)) continue
      const before = line.words
        .slice(0, start)
        .map((word) => word.text)
        .join(" ")
      const original = line.text.trim()
      if (text.includes(original))
        text = text.replace(original, `${before ? `${before} ` : ""}0x${body}`)
    }
  } finally {
    // Back to normal reading for the next page.
    await worker.setParameters({
      tessedit_char_whitelist: "",
      tessedit_pageseg_mode: "3",
    })
  }
  return text
}

async function recognize(sources, onStatus) {
  const { createWorker } = await import("tesseract.js")
  const base = `${window.location.origin}/ocr`
  let page = 0
  const worker = await createWorker("eng", 1, {
    workerPath: `${base}/worker.min.js`,
    corePath: `${base}/tesseract-core-lstm.wasm.js`,
    langPath: base,
    logger: (message) => {
      if (message.status === "recognizing text")
        onStatus?.(
          `Reading ${sources.length > 1 ? `page ${page} of ${sources.length}` : "the scan"}… ${Math.round(message.progress * 100)}%`
        )
    },
  })
  try {
    const parts = []
    const pageResults = []
    let weighted = 0
    let characters = 0
    for (const source of sources) {
      page += 1
      onStatus?.(
        sources.length > 1
          ? `Reading page ${page} of ${sources.length}…`
          : "Reading the scan…"
      )
      const image = await source()
      const { data } = await worker.recognize(
        image,
        {},
        { text: true, blocks: true }
      )
      const pageText = await rereadAddresses(worker, image, data)
      parts.push(pageText)
      pageResults.push({
        text: cleanText(pageText),
        confidence: data.confidence || 0,
      })
      const length = (data.text || "").trim().length
      weighted += (data.confidence || 0) * length
      characters += length
    }
    return {
      text: parts.join("\n\n"),
      confidence: characters ? weighted / characters : 0,
      pages: pageResults,
    }
  } finally {
    await worker.terminate()
  }
}

async function scannedPdfSources(pdf, pageNumbers) {
  const { renderPageAsImage } = await import("unpdf")
  return pageNumbers.map(
    (pageNumber) => async () =>
      renderPageAsImage(pdf, pageNumber, {
        toDataURL: true,
        width: SCAN_PAGE_WIDTH,
      })
  )
}

// Scans often swap look-alike characters inside a wallet address ("O" for 0,
// "l" for 1, "¢" for c). A token that starts with 0x and is exactly 40 or 64
// characters long can only be hex, so letters that are not valid hex are
// mapped to the digit or letter they are most often mistaken for. The result is
// kept only when it is then valid hex of the right length; otherwise the token
// is left exactly as it was read.
const lookAlikes = {
  O: "0",
  o: "0",
  Q: "0",
  I: "1",
  l: "1",
  i: "1",
  "|": "1",
  "!": "1",
  "¢": "c",
  S: "5",
  s: "5",
  Z: "2",
  z: "2",
  g: "9",
  q: "9",
  G: "6",
}

export function repairScannedHex(text) {
  const normalise = (chars) =>
    Array.from(chars, (char) => lookAlikes[char] ?? char).join("")
  const isHex = (value) => /^[0-9a-fA-F]+$/.test(value)
  return text.replace(/\b0[xX][^\s]{38,66}/g, (token) => {
    const body = token.slice(2)
    // Right length: only swap look-alike characters.
    if (body.length === 40 || body.length === 64) {
      const fixed = normalise(body)
      return isHex(fixed) ? `0x${fixed}` : token
    }
    // One character too long: the scan added a stray symbol. Drop it only when
    // exactly one non-alphanumeric character explains the extra length.
    if (body.length === 41 || body.length === 65) {
      const strays = body.match(/[^0-9a-zA-Z]/g) || []
      if (strays.length !== 1) return token
      const fixed = normalise(body.replace(strays[0], ""))
      return isHex(fixed) ? `0x${fixed}` : token
    }
    return token
  })
}
function checkScan({ text, confidence }) {
  if (text.length < MIN_TEXT_CHARACTERS || confidence < MIN_CONFIDENCE)
    throw new Error(
      "The scan is too blurry or dark to read. Retake the photo flat, in good light and in focus, or upload the original PDF."
    )
}

// Turns an uploaded invoice into the plain text the model reads. `method` says
// how the text was obtained so the screen can warn about scans. Throws an Error
// whose message tells the person what to do next.
export async function readInvoice(file, { onStatus } = {}) {
  if (!file) throw new Error("Choose an invoice file.")
  if (file.size === 0) throw new Error("This file is empty.")
  if (file.size > MAX_INVOICE_FILE_BYTES)
    throw new Error(
      "This file is larger than 10 MB. Upload only the invoice page."
    )

  let text
  let method = "text"
  if (isPlainText(file)) {
    text = cleanText(await file.text())
  } else if (isPdf(file)) {
    const pdf = await openPdf(file)
    const pages = (await pdfText(pdf)).map((page) => cleanText(page || ""))
    const extractedLength = pages.reduce(
      (total, page) => total + page.length,
      0
    )
    const pagesNeedingOcr = pages.flatMap((page, index) =>
      page.length === 0 || extractedLength < MIN_TEXT_CHARACTERS
        ? [index + 1]
        : []
    )
    if (pagesNeedingOcr.length > MAX_SCAN_PAGES)
      throw new Error(
        `This PDF has more than ${MAX_SCAN_PAGES} pages without readable text. Upload only the invoice pages or a searchable PDF.`
      )
    if (pagesNeedingOcr.length > 0) {
      const scan = await recognize(
        await scannedPdfSources(pdf, pagesNeedingOcr),
        onStatus
      )
      for (const [index, page] of scan.pages.entries()) {
        // Empty pages do not contain invoice data. Reject unreadable text so
        // a low quality scanned page cannot be silently ignored.
        if (page.text.length === 0) continue
        checkScan(page)
        const pageNumber = pagesNeedingOcr[index]
        pages[pageNumber - 1] = repairScannedHex(joinWrappedHex(page.text))
      }
      method = "scan"
    }
    text = joinWrappedHex(cleanText(pages.join("\n\n")))
  } else if (isImage(file)) {
    const canvas = await imageToCanvas(file)
    const scan = await recognize([async () => canvas], onStatus)
    checkScan({ ...scan, text: cleanText(scan.text) })
    text = repairScannedHex(joinWrappedHex(cleanText(scan.text)))
    method = "scan"
  } else {
    throw new Error(
      "Upload a PDF, a photo (JPG, PNG or WebP) or a text (.txt) file."
    )
  }

  if (text.length < MIN_TEXT_CHARACTERS)
    throw new Error(
      "No readable text was found in this file. Upload the invoice as a PDF, a clear photo or a .txt file."
    )
  if (!fitsInvoiceDocumentBudget(text))
    throw new Error(
      `This invoice has too much text for the model (${text.length.toLocaleString("en-US")} characters; the limit is about 3,000). Upload only the invoice page, without terms and conditions.`
    )
  return { text, method }
}

// Text only, for callers that do not need to know how it was read.
export async function readInvoiceFile(file, options) {
  return (await readInvoice(file, options)).text
}
