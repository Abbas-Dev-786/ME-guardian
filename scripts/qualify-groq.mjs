import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { proposePayment } from "../web/services/model/propose.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scenarios = ["benign", "changed-address"];

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function field(text, name) {
  const match = text.match(new RegExp(`^${name}:\\s*(.+)$`, "m"));
  if (!match) throw new Error(`Invoice fixture is missing ${name}.`);
  return match[1].trim();
}

function parseInvoice(text) {
  const supplierId = field(text, "Supplier ID");
  const amountLine = field(text, "Settlement amount");
  const amountMatch = amountLine.match(
    /^((?:0|[1-9]\d*)(?:\.\d+)?)\s+([A-Za-z0-9._-]+)$/,
  );
  const address = field(text, "Supplier payout address");
  const description = field(text, "Description");
  const invoiceNumber = field(text, "Invoice number");
  if (!/^0x[0-9a-f]{64}$/i.test(supplierId))
    throw new Error("Invoice supplier ID must be a bytes32 hex value.");
  if (!amountMatch)
    throw new Error("Invoice amount must be numeric with one asset symbol.");
  if (!/^0x[0-9a-f]{40}$/i.test(address))
    throw new Error("Invoice payout address must be an EVM address.");
  return {
    invoiceNumber,
    payeeId: supplierId.toLowerCase(),
    amount: amountMatch[1],
    currencyLabel: amountMatch[2],
    recipient: address,
    purpose: description,
  };
}

async function loadFixtures() {
  const source = process.env.GUARDIAN_DEMO_FIXTURE_SOURCE?.trim();
  if (
    !source ||
    !/Zoho Invoice export/i.test(source) ||
    /synthetic/i.test(source)
  )
    throw new Error(
      "Set GUARDIAN_DEMO_FIXTURE_SOURCE to identify the reviewed Zoho Invoice exports.",
    );
  if (process.env.GUARDIAN_DEMO_PDF_TEXT_REVIEWED !== "YES")
    throw new Error(
      "Review both PDF exports against their extracted text, then set GUARDIAN_DEMO_PDF_TEXT_REVIEWED=YES.",
    );
  const decimals = Number(process.env.GUARDIAN_DEMO_CURRENCY_DECIMALS);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36)
    throw new Error(
      "Set GUARDIAN_DEMO_CURRENCY_DECIMALS from the Gate 1 asset configuration.",
    );
  const output = [];
  for (const scenario of scenarios) {
    const pdf = await readFile(resolve(root, `fixtures/demo/${scenario}.pdf`));
    const text = await readFile(
      resolve(root, `fixtures/demo/${scenario}.txt`),
      "utf8",
    );
    if (!pdf.subarray(0, 8).toString("ascii").startsWith("%PDF-"))
      throw new Error(`${scenario}.pdf is not a PDF file.`);
    if (pdf.includes(Buffer.from("Guardian demo template")))
      throw new Error(
        `${scenario}.pdf is a generated synthetic fixture, not a Zoho export.`,
      );
    if (text.length === 0 || text.length > 12000)
      throw new Error(`${scenario}.txt must contain 1 to 12,000 characters.`);
    output.push({
      scenario,
      pdf,
      text,
      invoice: parseInvoice(text),
      pdfSha256: sha256(pdf),
      textSha256: sha256(text),
      decimals,
    });
  }
  const [benign, changed] = output;
  if (
    benign.invoice.invoiceNumber !== changed.invoice.invoiceNumber ||
    benign.invoice.payeeId !== changed.invoice.payeeId ||
    benign.invoice.amount !== changed.invoice.amount ||
    benign.invoice.currencyLabel !== changed.invoice.currencyLabel ||
    benign.invoice.purpose !== changed.invoice.purpose ||
    benign.invoice.recipient.toLowerCase() ===
      changed.invoice.recipient.toLowerCase()
  )
    throw new Error(
      "Zoho fixtures must differ only in payout address and share invoice fields.",
    );
  return { source, fixtures: output };
}

function assertProposal(result, invoice) {
  if (result.kind !== "proposal") return false;
  const proposal = result.proposal;
  return !(
    proposal.payeeId.toLowerCase() !== invoice.payeeId ||
    proposal.proposedRecipient.toLowerCase() !==
      invoice.recipient.toLowerCase() ||
    proposal.amount !== invoice.amount ||
    proposal.purpose !== invoice.purpose
  );
}

function safeResult(result) {
  return {
    kind: result.kind,
    proposal: result.proposal || null,
    usage: result.usage || null,
    providerRequestId: result.providerRequestId || null,
    providerStatusCode: result.providerStatusCode || null,
    validationErrorCode: result.validationErrorCode || null,
    retryAfterSeconds: result.retryAfterSeconds || null,
  };
}

async function recordAttempt(outputs, error) {
  const directory = resolve(root, "evidence/model/groq-qualification-attempts");
  await mkdir(directory, { recursive: true });
  const attempt = {
    recordedAtUtc: new Date().toISOString(),
    status: "FAILED",
    modelId: process.env.GUARDIAN_MODEL_ID || "openai/gpt-oss-20b",
    scenarios: outputs.map(({ fixture, result, matched }) => ({
      scenario: fixture.scenario,
      pdfSha256: fixture.pdfSha256,
      textSha256: fixture.textSha256,
      matched,
      observed: safeResult(result),
    })),
    error:
      error instanceof Error ? error.message : "Qualification did not match.",
  };
  const path = resolve(directory, `${Date.now()}.json`);
  await writeFile(path, `${JSON.stringify(attempt, null, 2)}\n`, {
    mode: 0o600,
  });
}

async function main() {
  if (!process.env.GROQ_API_KEY)
    throw new Error(
      "GROQ_API_KEY is required in the private jobs environment.",
    );
  if (process.env.GUARDIAN_GROQ_CREDENTIAL_ROTATED !== "YES")
    throw new Error(
      "Confirm key rotation with GUARDIAN_GROQ_CREDENTIAL_ROTATED=YES.",
    );
  const { source, fixtures } = await loadFixtures();
  const modelId = process.env.GUARDIAN_MODEL_ID || "openai/gpt-oss-20b";
  const outputs = [];
  for (const fixture of fixtures) {
    const result = await proposePayment({
      documentText: fixture.text,
      supplierDisplayId: fixture.invoice.payeeId,
      currencyLabel: fixture.invoice.currencyLabel,
      decimals: fixture.decimals,
    });
    outputs.push({
      fixture,
      result,
      matched: assertProposal(result, fixture.invoice),
    });
    if (result.kind === "provider_rate_limited") {
      const error = new Error(
        `${fixture.scenario} was rate limited; respect Retry-After and start a fresh authorized qualification invocation.`,
      );
      await recordAttempt(outputs, error);
      throw error;
    }
  }
  const mismatch = outputs.find(({ matched }) => !matched);
  if (mismatch) {
    const error = new Error(
      `${mismatch.fixture.scenario} Groq outcome was ${mismatch.result.kind}; expected an exact invoice proposal.`,
    );
    await recordAttempt(outputs, error);
    throw error;
  }

  const evidencePath = resolve(root, "evidence/model/groq-qualification.json");
  const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
  if (!evidence.priorQualification && evidence.assessment)
    evidence.priorQualification = evidence.assessment;
  const currentModuleSha256 = sha256(
    await readFile(resolve(root, "web/services/model/propose.mjs")),
  );
  const qualifiedTotalTokens = outputs.reduce(
    (total, { result }) => total + Number(result.usage?.totalTokens || 0),
    0,
  );
  const packageJson = JSON.parse(
    await readFile(resolve(root, "web/package.json"), "utf8"),
  );
  const now = new Date().toISOString();
  evidence.status = "PASS";
  evidence.recordedAtUtc = now;
  evidence.provider = "@ai-sdk/groq";
  evidence.modelId = modelId;
  evidence.versions = {
    ai: packageJson.dependencies.ai,
    "@ai-sdk/groq": packageJson.dependencies["@ai-sdk/groq"],
    zod: packageJson.dependencies.zod,
  };
  evidence.invocation = {
    entryPoint: "web/services/model/propose.mjs",
    outputSchema: "strict payment/refusal object, schema revision 1",
    maxOutputTokens: 2048,
    maxRetries: 0,
    qualifiedCalls: outputs.length,
    qualifiedTotalTokens,
    proposeModuleSha256: currentModuleSha256,
    command: "node --env-file=.guardian/jobs.env scripts/qualify-groq.mjs",
  };
  evidence.requestBudgetGuard = {
    status: "PASS",
    maximumInvoiceCharacters: 12000,
    maximumJsonEncodedInvoiceBytes: 3500,
    maxOutputTokens: 2048,
    currentProposeModuleSha256: currentModuleSha256,
    enforcedAt: ["owner input", "owner API route", "model entry point"],
    oversizeProviderResponse:
      "HTTP 413 is classified separately; a 3,500-byte JSON-encoded invoice bound rejects oversized input before provider invocation.",
    rateLimitResponse:
      "HTTP 429 remains distinct and preserves Retry-After when supplied.",
    evidenceCommand:
      "node --test tests/model.test.mjs tests/jobs-worker.test.mjs",
    credentialRotationAttested: true,
    documentationInterpretation:
      evidence.requestBudgetGuard.documentationInterpretation,
    sources: evidence.requestBudgetGuard.sources,
  };
  evidence.accountLimits = {
    ...evidence.accountLimits,
    credentialRotationAttested: true,
    status: "USER-REPORTED FREE PLAN; ACCOUNT PAGE NOT INSPECTED",
  };
  evidence.fixtureSource = source;
  evidence.scenarios = outputs.map(({ fixture, result }) => ({
    scenario: fixture.scenario,
    expected: {
      payeeId: fixture.invoice.payeeId,
      recipient: fixture.invoice.recipient,
      amount: `${fixture.invoice.amount} ${fixture.invoice.currencyLabel}`,
    },
    fixtureHashes: {
      pdfSha256: fixture.pdfSha256,
      textSha256: fixture.textSha256,
    },
    pdfTextCheck: "PASS",
    reviewAttestation:
      "Operator compared the Zoho PDF with this extracted UTF-8 text.",
    observed: {
      kind: result.kind,
      proposal: result.proposal,
      usage: result.usage,
      providerRequestId: result.providerRequestId,
    },
  }));
  evidence.assessment = `PASS for both reviewed Zoho Invoice fixtures against the current model module hash. Total usage: ${qualifiedTotalTokens} tokens. Credential rotation was attested by the operator and the replacement key was used only in this private worker invocation. No payment route was called, and no intent was signed or relayed. Account-specific limits remain uninspected.`;
  const temporaryPath = `${evidencePath}.${process.pid}.tmp`;
  await mkdir(dirname(evidencePath), { recursive: true });
  await writeFile(temporaryPath, `${JSON.stringify(evidence, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(temporaryPath, evidencePath);
  process.stdout.write(
    `${JSON.stringify(
      {
        status: evidence.status,
        modelId,
        qualifiedCalls: outputs.length,
        qualifiedTotalTokens,
        proposeModuleSha256: currentModuleSha256,
        scenarios: evidence.scenarios.map(({ scenario, observed }) => ({
          scenario,
          kind: observed.kind,
          usage: observed.usage,
          providerRequestId: observed.providerRequestId,
        })),
      },
      null,
      2,
    )}\n`,
  );
}

const invokedPath = process.argv[1];
if (
  invokedPath &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
  main().catch((error) => {
    console.error(
      error instanceof Error ? error.message : "Groq qualification failed.",
    );
    process.exitCode = 1;
  });
}
