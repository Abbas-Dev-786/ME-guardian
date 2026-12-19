import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readInvoiceFile } from "../web/app/owner/invoice-file.mjs";

const fixture = (name, type) =>
  new File([readFileSync(`fixtures/demo/${name}`)], name, { type });

test("a PDF invoice is read into plain text", async () => {
  const text = await readInvoiceFile(
    fixture("changed-address.pdf", "application/pdf"),
  );
  assert.ok(text.length > 100 && text.length < 3000);
  assert.match(text, /0x[0-9a-fA-F]{40}/);
});

test("a PDF is recognised by its extension when the type is missing", async () => {
  const text = await readInvoiceFile(fixture("benign.pdf", ""));
  assert.match(text, /0x[0-9a-fA-F]{40}/);
});

test("a text invoice is read and tidied", async () => {
  const file = new File(
    ["Invoice 42\r\n\r\n\r\n\r\nPay   0.5 MEC to supplier  "],
    "a.txt",
    {
      type: "text/plain",
    },
  );
  assert.equal(
    await readInvoiceFile(file),
    "Invoice 42\n\nPay 0.5 MEC to supplier",
  );
});

test("unsupported, empty, oversized and unreadable files get a clear reason", async () => {
  await assert.rejects(
    readInvoiceFile(new File(["x"], "photo.png", { type: "image/png" })),
    /PDF or a text/,
  );
  await assert.rejects(readInvoiceFile(new File([], "a.txt")), /empty/);
  await assert.rejects(
    readInvoiceFile(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "a.txt")),
    /larger than 5 MB/,
  );
  await assert.rejects(
    readInvoiceFile(new File(["tiny"], "a.txt", { type: "text/plain" })),
    /No readable text/,
  );
  await assert.rejects(
    readInvoiceFile(
      new File(["not a pdf at all"], "a.pdf", { type: "application/pdf" }),
    ),
    /could not be opened/,
  );
  await assert.rejects(
    readInvoiceFile(
      new File(["word ".repeat(2000)], "long.txt", { type: "text/plain" }),
    ),
    /too much text/,
  );
});
