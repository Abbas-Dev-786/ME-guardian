import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  readInvoiceFile,
  repairScannedHex,
} from "../web/app/owner/invoice-file.mjs";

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
    readInvoiceFile(
      new File(["x"], "report.docx", { type: "application/msword" }),
    ),
    /PDF, a photo/,
  );
  await assert.rejects(readInvoiceFile(new File([], "a.txt")), /empty/);
  await assert.rejects(
    readInvoiceFile(new File([new Uint8Array(10 * 1024 * 1024 + 1)], "a.txt")),
    /larger than 10 MB/,
  );
  await assert.rejects(
    readInvoiceFile(new File(["tiny"], "a.txt", { type: "text/plain" })),
    /No readable text was found/,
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

test("scan repair fixes look-alike characters only inside a full address", () => {
  const good = "0xD6678D08b2394dDDB3caC8e37757A5C84529c457";
  assert.equal(repairScannedHex(`Pay ${good} now`), `Pay ${good} now`);
  assert.equal(
    repairScannedHex("0xD6678D08b2394dDDB3caC8e37757A5C84529¢457"),
    good,
  );
  assert.equal(
    repairScannedHex(
      "0xD6678D08b2394dDDB3caC8e37757A5C84529cl57",
    ).toLowerCase(),
    "0xd6678d08b2394dddb3cac8e37757a5c84529c157",
  );
  assert.equal(
    repairScannedHex("0xD6678D08b2394dDDB3caC8e37757A5C84O29c457"),
    "0xD6678D08b2394dDDB3caC8e37757A5C84029c457",
  );
});

test("scan repair never invents an address from text that is not one", () => {
  const short = "0xD6678D08b2394dDDB3ca";
  assert.equal(repairScannedHex(short), short);
  const notHex = "0xD6678D08b2394dDDB3caC8e37757A5C84529c4#7";
  assert.equal(repairScannedHex(notHex), notHex);
  assert.equal(
    repairScannedHex("Invoice 0.0001 MEC to Oslo"),
    "Invoice 0.0001 MEC to Oslo",
  );
});

test("scan repair drops one stray symbol but nothing else", () => {
  const good = "0xD6678D08b2394dDDB3caC8e37757A5C84529c457";
  assert.equal(
    repairScannedHex("0xD6678D08b2394dDDB3caC8e37757A5C84529¢c457"),
    good,
  );
  // Two stray symbols, or an extra letter, is not explained by one stray symbol.
  const twoStrays = "0xD6678D08b2394dDDB3caC8e37757A5C8~4529¢c457";
  assert.equal(repairScannedHex(twoStrays), twoStrays);
  const extraLetter = "0xD6678D08b2394dDDB3caC8e37757A5C84529cc457";
  assert.equal(repairScannedHex(extraLetter), extraLetter);
});
