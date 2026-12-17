import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { getAddress, parseUnits } from 'viem';

const BASE = 'https://guardian-verifier-staging.abbasbhp787.workers.dev';
const API = BASE + '/api/v1/agent';
const VAULT = getAddress('0xA185D0B45Bfca192d4E32D2F154ECB040E16C91a');
const VAULT_B = getAddress('0xae9cBF420Ca5ca59175bCdBC299111a3B6b14671');
const PAYEE = '0x6a820f7c1511eea04718c7d53e98cf6765a867a36095cb7f60b0e27e09550223';
const PAYOUT = getAddress('0xD65c9B3F90ce8116c1566EF7ceF174D7FB921665');
const OTHER = getAddress('0x2B2702F21b323e56160FAA7D96F30F6B37630bd4');
const TX_B = '0x10a3a2197779a0de20d82d54679c1b8993c403a002748c6b999290fa9623dec7';
const TX_A = '0xb54dc586e99197608d81a2d4b6c2e7a8fdd5141605f50942f6066eb4dc0c9718';
const OUT = new URL('.', import.meta.url);

const secrets = JSON.parse(readFileSync(new URL('../../../.guardian/staging-exit-test.json', import.meta.url)));
const CRED = secrets.credential, STATUS_CRED = secrets.statusOnlyCredential;
const account = privateKeyToAccount(secrets.agentKey.startsWith('0x') ? secrets.agentKey : '0x' + secrets.agentKey);

const seen = []; // {route, status, versionHeader, errorShapeOk}
async function call(method, path, { cred, body, label } = {}) {
  const headers = {};
  if (cred) headers.Authorization = 'Bearer ' + cred;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  const isErr = res.status >= 400;
  seen.push({ label: label || `${method} ${path.replace(/0x[0-9a-f]{64}|[0-9a-f-]{36}/gi, ':id')}`, status: res.status,
    version: res.headers.get('guardian-api-version'), isErr,
    errShape: isErr ? !!(json && typeof json.error === 'string' && typeof json.code === 'string') : null });
  return { status: res.status, json, code: json?.code ?? null };
}

async function signRequest({ vault, operationId, payeeId, recipient, amount, purpose }) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const text = ['Guardian agent payment request', 'chainId: 400', `vault: ${getAddress(vault)}`,
    `operationId: ${operationId.toLowerCase()}`, `payeeId: ${payeeId.toLowerCase()}`,
    `recipient: ${getAddress(recipient)}`, `amount: ${amount}`, `purpose: ${JSON.stringify(purpose)}`,
    `issuedAt: ${issuedAt}`].join('\n');
  const signature = await account.signMessage({ message: text });
  return { vault, operationId, payeeId, proposedRecipient: recipient, amount, purpose, issuedAt, signature };
}

function verifyIntent(td, { vault, payeeId, recipient, amount }) {
  const p = [];
  const d = td.domain, m = td.message;
  if (d.name !== 'GuardianVault') p.push('domain.name');
  if (String(d.version) !== '1') p.push('domain.version');
  if (Number(d.chainId) !== 400) p.push('domain.chainId');
  if (getAddress(d.verifyingContract) !== getAddress(vault)) p.push('verifyingContract');
  if (getAddress(m.agentSigner) !== account.address) p.push('agentSigner');
  if (m.payeeId.toLowerCase() !== payeeId.toLowerCase()) p.push('payeeId');
  if (getAddress(m.proposedRecipient) !== getAddress(recipient)) p.push('recipient');
  if (m.asset !== '0x0000000000000000000000000000000000000000') p.push('asset');
  if (BigInt(m.amount) !== parseUnits(amount, 18)) p.push('amount');
  if (td.primaryType !== 'PaymentIntent') p.push('primaryType');
  return p;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FINAL = new Set(['confirmed-executed', 'confirmed-denied', 'held', 'reverted', 'dropped', 'replaced', 'cancelled', 'orphaned', 'ambiguous', 'failed']);

async function poll(operationId, cred = CRED) {
  let last;
  for (let i = 0; i < 60; i++) {
    last = await call('GET', `/payments/${operationId}`, { cred });
    if (last.status !== 200 || FINAL.has(last.json?.status)) return last;
    await sleep(4000);
  }
  return last;
}

// Full two-step flow. Returns {stage, ...}
async function pay({ operationId = randomUUID(), vault = VAULT, payeeId = PAYEE, recipient = PAYOUT, amount, purpose, cred = CRED }) {
  const body = await signRequest({ vault, operationId, payeeId, recipient, amount, purpose });
  const r1 = await call('POST', '/payment-requests', { cred, body });
  const out = { operationId, step1: { status: r1.status, code: r1.code } };
  if (r1.status !== 202) { out.stage = 'step1'; out.body = r1.json; return out; }
  const td = r1.json.typedData;
  const problems = verifyIntent(td, { vault, payeeId, recipient, amount });
  if (problems.length) { out.stage = 'intent-rejected'; out.problems = problems; return out; }
  const { EIP712Domain, ...types } = td.types;
  const signature = await account.signTypedData({ domain: { ...td.domain, chainId: Number(td.domain.chainId) }, types, primaryType: td.primaryType,
    message: Object.fromEntries(Object.entries(td.message).map(([k, v]) => [k, (types.PaymentIntent.find((f) => f.name === k)?.type.startsWith('uint')) ? BigInt(v) : v])) });
  const r2 = await call('POST', '/payment-signatures', { cred, body: { requestHash: r1.json.requestHash, signature } });
  out.step2 = { status: r2.status, code: r2.code };
  if (r2.status !== 200) { out.stage = 'step2'; out.body = r2.json; return out; }
  out.transactionHash = r2.json.transactionHash ?? null;
  const fin = await poll(operationId, cred);
  out.stage = 'final'; out.final = fin;
  return out;
}

const checks = [];
const add = (id, name, pass, status, code, detail) => checks.push({ id, name, pass: !!pass, status: status ?? null, code: code ?? null, detail });

// 1
const op1 = randomUUID();
const p1 = await pay({ operationId: op1, amount: '0.0000001', purpose: 'Phase 5 exit test' });
const f1 = p1.final?.json;
const tx1 = f1?.transactionHash || p1.transactionHash || null;
add(1, 'Pay approved supplier, two-step flow', f1?.status === 'confirmed-executed', p1.final?.status ?? p1.step1.status, p1.final?.code ?? p1.step1.code,
  { operationId: op1, transactionHash: tx1, finalStatus: f1?.status ?? p1.stage, decision: f1?.decision, reasonCode: f1?.reasonCode, step1: p1.step1, step2: p1.step2, problems: p1.problems });

// 2
if (tx1) {
  const r = await call('GET', `/receipts/${tx1}`, { cred: CRED });
  const s = JSON.stringify(r.json || {}).toLowerCase();
  const executed = /executed/i.test(r.json?.decision || '') || r.json?.status === 'confirmed-executed';
  const vaultA = s.includes(VAULT.toLowerCase());
  add(2, 'Receipt shows executed decision for vault A', r.status === 200 && executed && vaultA, r.status, r.code,
    { transactionHash: tx1, receiptStatus: r.json?.status, decision: r.json?.decision, mentionsVaultA: vaultA, transactionTo: r.json?.transaction?.to, receiptKeys: Object.keys(r.json || {}) });
} else add(2, 'Receipt shows executed decision for vault A', false, null, null, 'no transaction hash from step 1');

// 3
{
  const body = await signRequest({ vault: VAULT, operationId: op1, payeeId: PAYEE, recipient: PAYOUT, amount: '0.0000001', purpose: 'Phase 5 exit test' });
  const r = await call('POST', '/payment-requests', { cred: CRED, body, label: 'POST /payment-requests (retry)' });
  const same = r.json?.operationId === op1;
  const txRet = r.json?.transactionHash ?? null;
  add(3, 'Retry same operationId returns existing payment', r.status === 200 && same && (!txRet || txRet === tx1), r.status, r.code,
    { operationId: op1, returnedStatus: r.json?.status, returnedTransactionHash: txRet, originalTransactionHash: tx1, noNewTransaction: !txRet || txRet === tx1 });
}

// 4
{
  const body = await signRequest({ vault: VAULT_B, operationId: randomUUID(), payeeId: PAYEE, recipient: PAYOUT, amount: '0.0000001', purpose: 'Phase 5 wrong vault' });
  const r = await call('POST', '/payment-requests', { cred: CRED, body });
  add(4, 'Payment naming vault B refused', r.status === 403 && r.code === 'wrong_vault', r.status, r.code, { body: r.json });
}

// 5
{
  const p = await pay({ amount: '0.000002', purpose: 'Phase 5 over cap' });
  const refused = p.stage === 'step1' || p.stage === 'step2';
  const denied = p.final?.json?.status === 'confirmed-denied';
  add(5, 'Over-cap amount refused or denied', refused || denied, p.final?.status ?? p.step2?.status ?? p.step1.status, p.final?.code ?? p.step2?.code ?? p.step1.code,
    { operationId: p.operationId, stage: p.stage, finalStatus: p.final?.json?.status, reasonCode: p.final?.json?.reasonCode, decision: p.final?.json?.decision, transactionHash: p.final?.json?.transactionHash ?? p.transactionHash ?? null, executed: p.final?.json?.status === 'confirmed-executed' });
}

// 6
{
  const p = await pay({ recipient: OTHER, amount: '0.0000001', purpose: 'Phase 5 wrong recipient' });
  const refused = p.stage === 'step1' || p.stage === 'step2';
  const denied = p.final?.json?.status === 'confirmed-denied';
  add(6, 'Non-approved recipient refused or denied', refused || denied, p.final?.status ?? p.step2?.status ?? p.step1.status, p.final?.code ?? p.step2?.code ?? p.step1.code,
    { operationId: p.operationId, stage: p.stage, finalStatus: p.final?.json?.status, reasonCode: p.final?.json?.reasonCode, decision: p.final?.json?.decision, transactionHash: p.final?.json?.transactionHash ?? p.transactionHash ?? null, body: p.body });
}

// 7
{
  const body = await signRequest({ vault: VAULT, operationId: randomUUID(), payeeId: PAYEE, recipient: PAYOUT, amount: '0.0000001', purpose: 'Phase 5 status-only' });
  const a = await call('POST', '/payment-requests', { cred: STATUS_CRED, body, label: 'POST /payment-requests (status-only cred)' });
  const b = tx1 || op1 ? await call('GET', `/payments/${op1}`, { cred: STATUS_CRED, label: 'GET /payments/:id (status-only cred)' }) : { status: null };
  add(7, 'Status-only credential: payment refused, status read works',
    a.status === 403 && a.code === 'scope_missing' && b.status === 200 && b.json?.operationId === op1, `${a.status}/${b.status}`, a.code,
    { paymentRequest: { status: a.status, code: a.code }, statusRead: { status: b.status, paymentStatus: b.json?.status } });
}

// 8
{
  const fake = 'gak_' + randomBytes(32).toString('base64url').slice(0, 43);
  const id = randomUUID();
  const a = await call('GET', `/payments/${id}`, { label: 'GET /payments/:id (no cred)' });
  const b = await call('GET', `/payments/${id}`, { cred: fake, label: 'GET /payments/:id (fake cred)' });
  add(8, 'No credential and fake credential give 401', a.status === 401 && b.status === 401, `${a.status}/${b.status}`, `${a.code}/${b.code}`,
    { noCredential: { status: a.status, code: a.code }, fakeCredential: { status: b.status, code: b.code } });
}

// 9
{
  const r = await call('GET', `/payments/${randomUUID()}`, { cred: CRED });
  add(9, 'Random operationId status is 404', r.status === 404, r.status, r.code, { body: r.json });
}

// 10
{
  const b = await call('GET', `/receipts/${TX_B}`, { cred: CRED });
  const a = await call('GET', `/receipts/${TX_A}`, { cred: CRED });
  add(10, 'Vault B receipt refused (404), vault A past receipt 200', b.status === 404 && a.status === 200, `${b.status}/${a.status}`, `${b.code}/${a.code}`,
    { vaultB: { transactionHash: TX_B, status: b.status, code: b.code }, vaultA: { transactionHash: TX_A, status: a.status, receiptStatus: a.json?.status, decision: a.json?.decision } });
}

// 11
{
  const body = { operationId: randomUUID(), proposalInput: { documentText: 'Invoice 42 from ACME Supplies. Date 2026-12-14. 1 x widget service. Total due: 0.0000001 MEC. Payment reference INV-42.', supplierDisplayId: 'ACME', currencyLabel: 'MEC', decimals: 18 } };
  const r = await call('POST', '/proposals', { cred: CRED, body });
  const shapeOk = r.status >= 400 ? (typeof r.json?.error === 'string' && typeof r.json?.code === 'string') : (r.status === 202 && !!r.json?.jobId);
  add(11, 'Proposal creation (503 expected on staging)', shapeOk, r.status, r.code, { body: r.json });
}

// 12
{
  const noVer = seen.filter((s) => s.version !== '1');
  const badErr = seen.filter((s) => s.isErr && !s.errShape);
  add(12, 'All responses carry Guardian-Api-Version: 1; all errors have error+code', noVer.length === 0 && badErr.length === 0, null, null,
    { responses: seen.length, missingOrWrongVersionHeader: noVer.map((s) => `${s.label} ${s.status} [${s.version}]`), errorsWithoutShape: badErr.map((s) => `${s.label} ${s.status}`) });
}

const report = { checkedAt: new Date().toISOString(), baseUrl: BASE, vault: VAULT, checks, docIssues: [] };
writeFileSync(new URL('report.json', OUT), JSON.stringify(report, null, 2));
for (const c of checks) console.log(c.id, c.pass ? 'PASS' : 'FAIL', c.status, c.code, c.name);
console.log('tx1', tx1);
