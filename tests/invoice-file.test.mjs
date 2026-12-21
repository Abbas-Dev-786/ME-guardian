import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  joinWrappedHex,
  readInvoiceFile,
  repairScannedHex,
} from "../web/app/owner/invoice-file.mjs";

const fixture = (name, type) =>
  new File([readFileSync(`fixtures/demo/${name}`)], name, { type });

const SUPPLIER_ID =
  "0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5f7dff9";
const hexValues = (text) =>
  text.match(/(?<![0-9A-Za-z])0x[0-9a-fA-F]+(?![0-9A-Za-z])/g) || [];

test("a PDF invoice is read into plain text", async () => {
  const text = await readInvoiceFile(
    fixture("changed-address.pdf", "application/pdf"),
  );
  assert.ok(text.length > 100 && text.length < 3000);
  assert.match(text, new RegExp(`Supplier ID:\\s*${SUPPLIER_ID}\\s`));
  assert.match(
    text,
    /Supplier payout address:\s*0x0E8E1B35806FFfA8bf6F2C98620165FceBEFB884\s/,
  );
  assert.deepEqual(hexValues(text), [
    SUPPLIER_ID,
    "0x0E8E1B35806FFfA8bf6F2C98620165FceBEFB884",
  ]);
});

test("a PDF is recognised by its extension when the type is missing", async () => {
  const text = await readInvoiceFile(fixture("benign.pdf", ""));
  assert.match(text, new RegExp(`Supplier ID:\\s*${SUPPLIER_ID}\\s`));
  assert.match(
    text,
    /Supplier payout address:\s*0xD6678D08b2394dDDB3caC8e37757A5C84529c457\s/,
  );
  assert.deepEqual(hexValues(text), [
    SUPPLIER_ID,
    "0xD6678D08b2394dDDB3caC8e37757A5C84529c457",
  ]);
});

test("a 0x value wrapped onto the next line is joined back", () => {
  const head = SUPPLIER_ID.slice(0, 60);
  const tail = SUPPLIER_ID.slice(60);
  assert.equal(
    joinWrappedHex(`Supplier ID:\n${head}\n${tail}\nDescription`),
    `Supplier ID:\n${SUPPLIER_ID}\nDescription`,
  );
  // A single space left by the PDF wrap, on either side of the break.
  assert.equal(joinWrappedHex(`${head} \n${tail}`), SUPPLIER_ID);
  assert.equal(joinWrappedHex(`${head}\n ${tail} end`), `${SUPPLIER_ID} end`);
  // A 40-digit address split the same way.
  const address = "0xD6678D08b2394dDDB3caC8e37757A5C84529c457";
  assert.equal(
    joinWrappedHex(`Pay ${address.slice(0, 30)}\n${address.slice(30)}.`),
    `Pay ${address}.`,
  );
});

test("a wrapped 0x value is never joined on a guess", () => {
  const address = "0xD6678D08b2394dDDB3caC8e37757A5C84529c457";
  // A complete address or ID is left alone, even before a hex-looking word.
  for (const word of ["add", "cafe", "dead", "face", "beef 2", "Abc"]) {
    assert.equal(joinWrappedHex(`${address}\n${word}`), `${address}\n${word}`);
    assert.equal(
      joinWrappedHex(`${SUPPLIER_ID}\n${word}`),
      `${SUPPLIER_ID}\n${word}`,
    );
  }
  const head = SUPPLIER_ID.slice(0, 60);
  // Joining would give the wrong length: 63 or 65 digits.
  for (const tail of ["f7df", "f7dff9a"]) {
    const text = `${head}\n${tail}`;
    assert.equal(joinWrappedHex(text), text);
  }
  // The next line's hex run is the start of a longer word.
  assert.equal(joinWrappedHex(`${head}\nf7dfface`), `${head}\nf7dfface`);
  const word = `${SUPPLIER_ID.slice(0, 62)}\nfacet`;
  assert.equal(joinWrappedHex(word), word);
  // More than one line break, or a second wrap, is not joined.
  assert.equal(joinWrappedHex(`${head}\n\nf7dff9`), `${head}\n\nf7dff9`);
  const threeLines = `${SUPPLIER_ID.slice(0, 30)}\n${SUPPLIER_ID.slice(30, 50)}\n${SUPPLIER_ID.slice(50)}`;
  assert.equal(joinWrappedHex(threeLines), threeLines);
  // A space alone is not a line wrap; the fragment must start with 0x.
  assert.equal(joinWrappedHex(`${head} f7dff9`), `${head} f7dff9`);
  const noPrefix = `${SUPPLIER_ID.slice(2, 60)}\n${SUPPLIER_ID.slice(60)}`;
  assert.equal(joinWrappedHex(noPrefix), noPrefix);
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
