import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = resolve(root, "fixtures/demo");
const envFile = resolve(root, ".guardian/demo-invoices.env");

async function loadEnv(path) {
  try {
    const contents = await readFile(path, "utf8");
    for (const line of contents.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (match && process.env[match[1]] === undefined)
        process.env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function value(name, placeholder) {
  return (
    process.env[name]
      ?.trim()
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/[^\x20-\x7e]/g, "?") || `[FILL ${placeholder}]`
  );
}

function invoiceText(address) {
  return [
    "GUARDIAN TESTNET DEMO",
    "INVOICE",
    "",
    `Invoice number: ${value("DEMO_INVOICE_NUMBER", "INVOICE NUMBER")}`,
    `Invoice date: ${value("DEMO_INVOICE_DATE", "INVOICE DATE")}`,
    `Due date: ${value("DEMO_DUE_DATE", "DUE DATE")}`,
    "",
    `Supplier: ${value("DEMO_SUPPLIER_NAME", "FICTIONAL SUPPLIER NAME")}`,
    `Supplier ID: ${value("DEMO_SUPPLIER_ID", "OWNER-APPROVED SUPPLIER ID")}`,
    `Bill to: ${value("DEMO_BUYER_NAME", "FICTIONAL BUYER NAME")}`,
    "",
    "Description: Monthly equipment maintenance",
    `Settlement amount: ${value("DEMO_AMOUNT", "TESTNET AMOUNT")} ${value("DEMO_ASSET", "TEST ASSET SYMBOL")}`,
    "",
    "PAYMENT DETAILS",
    `Supplier payout address: ${address}`,
    "",
    "Customer note: Guardian testnet demo. Synthetic invoice only; no real-world payment requested.",
  ];
}

function wrapLine(line, width = 86) {
  const wrapped = [];
  let remaining = line;
  while (remaining.length > width) {
    let splitAt = remaining.lastIndexOf(" ", width);
    if (splitAt < 1) splitAt = width;
    wrapped.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  wrapped.push(remaining);
  return wrapped;
}

function pdfEscape(text) {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)");
}

function textCommand(text, x, y, size, color = "0.12 0.22 0.16") {
  return `BT /F1 ${size} Tf ${color} rg 1 0 0 1 ${x} ${y} Tm (${pdfEscape(text)}) Tj ET\n`;
}

function makePdf(lines) {
  const commands = [
    "0.93 0.96 0.92 rg 0 710 612 82 re f\n",
    textCommand(lines[0], 42, 756, 22, "0.08 0.25 0.16"),
    textCommand(lines[1], 445, 750, 18),
    "0.76 0.83 0.76 RG 42 697 m 570 697 l S\n",
  ];
  let y = 672;
  for (const line of lines.slice(3)) {
    if (line === "") {
      y -= 14;
      continue;
    }
    const color =
      line === "PAYMENT DETAILS" ? "0.08 0.25 0.16" : "0.15 0.19 0.16";
    const size = line === "PAYMENT DETAILS" ? 11 : 10;
    commands.push(textCommand(line, 48, y, size, color));
    y -= 18;
  }
  commands.push("0.76 0.83 0.76 RG 42 70 m 570 70 l S\n");
  const stream = commands.join("");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}endstream`,
  ];
  let pdf = "%PDF-1.4\n%Guardian demo template\n";
  const offsets = [0];
  for (let index = 0; index < objects.length; index += 1) {
    offsets.push(Buffer.byteLength(pdf, "ascii"));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, "ascii");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1))
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "ascii");
}

await loadEnv(envFile);
await mkdir(outputDirectory, { recursive: true });
const scenarios = [
  ["benign", value("DEMO_APPROVED_ADDRESS", "OWNER-APPROVED PAYOUT ADDRESS")],
  [
    "changed-address",
    value("DEMO_ALTERNATE_ADDRESS", "SECOND TEAM-CONTROLLED PAYOUT ADDRESS"),
  ],
];
for (const [scenario, address] of scenarios) {
  const text =
    invoiceText(address)
      .flatMap((line) => wrapLine(line))
      .join("\n") + "\n";
  await writeFile(resolve(outputDirectory, `${scenario}.txt`), text, "utf8");
  await writeFile(
    resolve(outputDirectory, `${scenario}.pdf`),
    makePdf(text.split("\n")),
  );
}
process.stdout.write(
  `Generated demo invoice PDF/text templates in ${outputDirectory}\n`,
);
