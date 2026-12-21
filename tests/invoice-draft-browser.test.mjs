import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const rootRequire = createRequire(import.meta.url);
const cloudflareRequire = createRequire(
  rootRequire.resolve("@opennextjs/cloudflare/package.json"),
);
const { build } = cloudflareRequire("esbuild");
// Chrome or Edge: GUARDIAN_BROWSER_PATH or CHROME_PATH first, then the usual
// Windows, Linux and macOS install paths. Without one the test is skipped.
const browser = [
  process.env.GUARDIAN_BROWSER_PATH,
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => path && existsSync(path));
const skip = browser
  ? false
  : "no Chrome or Edge found; set GUARDIAN_BROWSER_PATH to run it";

test(
  "replacing or removing an invoice clears its proposal, reference and draft",
  { skip, timeout: 105000 },
  async (t) => {
    const entry = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { PaymentConsole } from './web/app/owner/payment-console.jsx';
    const owner='0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554';
    const recipient='0xD6678D08b2394dDDB3caC8e37757A5C84529c457';
    const payee='0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5f7dff9';
    let jobs=0; const operationIds=[]; const jobBodies=[]; const posted=[]; let symbol='MEC';
    window.fetch=async (url,opts={})=>{
      if(String(url).includes('payment-operations') && opts.method==='POST') {
        posted.push(JSON.parse(opts.body));
        return Response.json({error:'duplicate',code:'DUPLICATE_INVOICE',existingOperationId:'33333333-3333-4333-8333-333333333333',existingStatus:'submitted'},{status:409});
      }
      if(String(url).includes('payment-jobs') && opts.method==='POST') {
        jobs++;
        const body=JSON.parse(opts.body); jobBodies.push(body);
        operationIds.push(body.operationId);
        return Response.json(jobs===1 ? {status:'proposal-ready',jobId:'first',proposal:{payeeId:payee,proposedRecipient:recipient,amount:'0.0002',purpose:'Invoice A'}} : {status:'refused',jobId:'second'});
      }
      if(String(url).includes('payment-jobs'))return Response.json({status:jobs===1?'proposal-ready':'refused',jobId:jobs===1?'first':'second'});
      return Response.json({owner,chainId:400,vault:'0x660d0E2046A8c76e05C742BB55405cf84b98453b',...(symbol?{symbol}:{}),asset:'0x0000000000000000000000000000000000000000',decimals:18,payee:{payoutAddress:recipient,active:true,version:'1'}});
    };
    const root=createRoot(document.getElementById('app'));
    root.render(React.createElement(PaymentConsole,{address:owner,key:'first'}));
    const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const set=(input,value)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));};
    const upload=async (name)=>{const input=document.querySelector('input[type=file]');const files=new DataTransfer();files.items.add(new File(['Sample '+name+' invoice with enough readable text'],name+'.txt',{type:'text/plain'}));input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));await wait(600)};
    const reference=()=>document.querySelector('input[placeholder="e.g. INV-0042"]');
    const alerts=()=>[...document.querySelectorAll('[role=alert]')].map(x=>x.textContent).join(' ');
    const key='guardian.payment-operation.v2.400.0x660d0e2046a8c76e05c742bb55405cf84b98453b.'+owner.toLowerCase();
    const jobKey=key+'.model-job';
    (async()=>{try{
      await wait(500); set(document.querySelector('input'),payee); await wait(700);
      await upload('A'); if(document.querySelector('input[inputmode=decimal]').value!=='0.0002')throw Error('proposal A missing');
      if(jobBodies[0].proposalInput.currencyLabel!=='MEC')throw Error('model not told the asset symbol: '+JSON.stringify(jobBodies[0].proposalInput));
      if(!document.body.textContent.includes('Amount (MEC)'))throw Error('amount label omits the asset symbol');
      if(!sessionStorage.getItem(jobKey)?.includes('Sample A'))throw Error('invoice draft not kept for this tab');
      if(JSON.stringify(localStorage).includes('Sample A'))throw Error('invoice text written to localStorage');
      set(reference(),'INV-A');
      [...document.querySelectorAll('button')].find(x=>x.textContent.includes('Read again')).click();await wait(600);
      if(document.querySelector('input[inputmode=decimal]').value)throw Error('refused reread retained old amount');
      if(reference().value!=='INV-A')throw Error('reading the same invoice again dropped its reference');
      set(document.querySelector('input'),'another supplier');await wait(400);
      [...document.querySelectorAll('button')].find(x=>x.textContent.includes('Read invoice')).click();await wait(600);
      if(operationIds[1]===operationIds[2])throw Error('supplier change reused model operation ID');
      document.querySelector('[aria-label="Remove invoice"]').click();await wait(100);
      if(JSON.stringify(localStorage).includes('Sample A')||JSON.stringify(sessionStorage).includes('Sample A'))throw Error('removed text remains');
      if(reference().value)throw Error('reference kept after the invoice was removed');
      set(reference(),'INV-A');
      await upload('B');
      if(reference().value)throw Error('reference of invoice A kept for invoice B');
      if(document.querySelector('input[inputmode=decimal]').value)throw Error('stale amount retained');
      if([...document.querySelectorAll('input')].some(x=>x.value==='Invoice A'))throw Error('stale purpose retained');
      document.querySelector('form').requestSubmit();await wait(100);
      if(document.querySelector('[role=alertdialog][data-open]'))throw Error('stale payment can be reviewed');
      localStorage.setItem(key,JSON.stringify({operationId:'11111111-1111-4111-8111-111111111111',status:'confirmed-executed',payload:{payeeId:payee,proposedRecipient:recipient,amount:'0.0002',purpose:'Invoice A',invoiceReference:'INV-SAVED'},transactionHash:'0x'+'11'.repeat(32),settlementTransactionHash:'0x'+'22'.repeat(32)}));
      root.render(React.createElement(PaymentConsole,{address:owner,key:'reloaded'})); await wait(700);
      if(!document.body.textContent.includes('22'.repeat(32)))throw Error('settlement missing after reload');
      if(reference().value!=='INV-SAVED')throw Error('saved operation reference not restored: '+reference().value);
      [...document.querySelectorAll('button')].find(x=>x.textContent.includes('Start a new payment')).click();await wait(100);
      if(document.querySelector('input[inputmode=decimal]').value)throw Error('old amount remains in new payment');
      if(document.querySelector('input').value)throw Error('old supplier remains in new payment');
      if(reference().value)throw Error('old reference remains in new payment');
      if(sessionStorage.getItem(jobKey))throw Error('invoice draft kept for a new payment');
      // A saved invoice older than a day is dropped, not restored.
      sessionStorage.setItem(jobKey,JSON.stringify({operationId:'22222222-2222-4222-8222-222222222222',documentText:'Sample OLD invoice text',proposalInput:{},savedAt:Date.now()-25*3600*1000}));
      root.render(React.createElement(PaymentConsole,{address:owner,key:'expired'})); await wait(700);
      if(sessionStorage.getItem(jobKey))throw Error('expired invoice draft kept');
      if(document.querySelector('textarea').value.includes('Sample OLD'))throw Error('expired invoice draft restored');
      // A draft left in localStorage by an earlier version is deleted, not restored.
      localStorage.setItem(jobKey,JSON.stringify({operationId:'22222222-2222-4222-8222-222222222222',documentText:'Sample LEGACY invoice text',proposalInput:{},savedAt:Date.now()}));
      root.render(React.createElement(PaymentConsole,{address:owner,key:'legacy'})); await wait(700);
      if(localStorage.getItem(jobKey))throw Error('localStorage invoice draft kept');
      if(document.querySelector('textarea').value.includes('Sample LEGACY'))throw Error('localStorage invoice draft restored');
      sessionStorage.setItem(jobKey,JSON.stringify({operationId:'22222222-2222-4222-8222-222222222222',documentText:'Sample FRESH invoice text',proposalInput:{},savedAt:Date.now()}));
      root.render(React.createElement(PaymentConsole,{address:owner,key:'fresh'})); await wait(700);
      if(!document.querySelector('textarea').value.includes('Sample FRESH'))throw Error('fresh invoice draft not restored');
      // The invoice reference is required and sent, and a duplicate names the existing payment.
      set(document.querySelector('input'),payee); set(document.querySelector('input[inputmode=decimal]'),'0.0001');
      set(document.querySelector('input[maxlength="240"]'),'Invoice 42');
      await wait(700); document.querySelector('form').requestSubmit(); await wait(100);
      if(document.querySelector('[role=alertdialog][data-open]'))throw Error('payment without a reference can be reviewed');
      if(!alerts().includes('Enter the invoice reference'))throw Error('missing reference not explained: '+alerts());
      set(reference(),' INV-0042 ');
      document.querySelector('form').requestSubmit(); await wait(100);
      const confirm=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('Confirm payment request'));
      if(!confirm)throw Error('payment review did not open');
      if(!document.querySelector('[role=alertdialog]').textContent.includes('INV-0042'))throw Error('review omits the invoice reference');
      confirm.click(); await wait(800);
      if(posted.length!==1||posted[0].invoiceReference!=='INV-0042')throw Error('invoice reference not sent: '+JSON.stringify(posted));
      if(!alerts().includes('33333333-3333-4333-8333-333333333333')||!alerts().includes('already submitted'))throw Error('duplicate not shown: '+alerts());
      // Without a usable asset symbol the model is not asked to read the invoice.
      for(const missing of ['', 'Native asset']){
        localStorage.clear(); sessionStorage.clear(); symbol=missing; const before=jobs;
        root.render(React.createElement(PaymentConsole,{address:owner,key:'no-symbol-'+missing})); await wait(700);
        set(document.querySelector('input'),payee); await wait(700);
        await upload('C');
        if(jobs!==before)throw Error('model called without an asset symbol ('+missing+')');
        if(!alerts().includes('symbol is unavailable'))throw Error('missing symbol not explained: '+alerts());
        if(document.body.textContent.includes('Amount ('))throw Error('amount label invents a symbol');
      }
      document.getElementById('result').textContent='PASS';
    }catch(e){document.getElementById('result').textContent='FAIL: '+e.message}})();`;
    const bundle = await build({
      stdin: { contents: entry, resolveDir: process.cwd(), loader: "jsx" },
      bundle: true,
      write: false,
      platform: "browser",
      jsx: "automatic",
      alias: { "@": resolve("web") },
    });
    const server = createServer((req, res) => {
      if (req.url === "/bundle.js") {
        res.setHeader("content-type", "application/javascript");
        res.end(bundle.outputFiles[0].contents);
      } else {
        res.setHeader("content-type", "text/html");
        res.end(
          '<div id="app"></div><pre id="result">WAITING</pre><script src="/bundle.js"></script>',
        );
      }
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    try {
      const output = await new Promise((done, reject) => {
        const child = spawn(
          browser,
          [
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-extensions",
            "--virtual-time-budget=25000",
            `--user-data-dir=${mkdtempSync(join(tmpdir(), "guardian-invoice-test-"))}`,
            "--dump-dom",
            `http://127.0.0.1:${server.address().port}/`,
          ],
          { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
        );
        let stdout = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.on("error", reject);
        child.on("close", (code) =>
          code === 0
            ? done(stdout)
            : reject(new Error(`Browser exited ${code}`)),
        );
        t.signal.addEventListener("abort", () => child.kill(), { once: true });
      });
      assert.equal(output.match(/<pre id="result"[^>]*>([^<]+)/)?.[1], "PASS");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
);
