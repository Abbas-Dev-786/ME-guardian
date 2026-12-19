import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const sha = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

// The scanned-invoice reader loads these files from the app's own origin. If a
// package is upgraded without running `npm run ocr:sync`, the copies in
// web/public/ocr no longer match the library that uses them.
test("the self-hosted OCR files match the installed packages", () => {
  const pairs = [
    [
      "node_modules/tesseract.js/dist/worker.min.js",
      "web/public/ocr/worker.min.js",
    ],
    [
      "node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js",
      "web/public/ocr/tesseract-core-lstm.wasm.js",
    ],
    [
      "node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
      "web/public/ocr/eng.traineddata.gz",
    ],
  ];
  for (const [installed, served] of pairs)
    assert.equal(
      sha(served),
      sha(installed),
      `${served} is out of date; run npm run ocr:sync`,
    );
});
