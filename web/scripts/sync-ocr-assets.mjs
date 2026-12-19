// Copies the OCR files that the browser needs from node_modules into
// web/public/ocr. They are committed so the app serves them from its own origin
// and never asks a third-party CDN for code or language data. Run this after
// upgrading tesseract.js or @tesseract.js-data/eng:
//   npm run ocr:sync
import { copyFileSync, mkdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const target = join(root, "web", "public", "ocr")

const files = [
  ["node_modules/tesseract.js/dist/worker.min.js", "worker.min.js"],
  [
    "node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js",
    "tesseract-core-lstm.wasm.js",
  ],
  [
    "node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
    "eng.traineddata.gz",
  ],
]

mkdirSync(target, { recursive: true })
for (const [from, to] of files) {
  copyFileSync(join(root, from), join(target, to))
  console.log(`copied ${from} -> web/public/ocr/${to}`)
}
