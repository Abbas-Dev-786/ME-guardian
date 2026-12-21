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
  "payment review needs an invoice reference and closes immediately when submission starts",
  { skip, timeout: 105000 },
  async (context) => {
    const entry = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { PaymentConsole } from './web/app/owner/payment-console.jsx';
    const owner='0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554';
    const recipient='0xD6678D08b2394dDDB3caC8e37757A5C84529c457';
    const payee='0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5f7dff9';
    const jobKey='guardian.payment-operation.v2.400.0x660d0e2046a8c76e05c742bb55405cf84b98453b.'+owner.toLowerCase()+'.model-job';
    let submissions=0; const bodies=[]; let release;
    window.fetch=async (url,opts={})=>{
      if(opts.method==='POST') {
        submissions++; bodies.push(JSON.parse(opts.body));
        return new Promise(resolve=>{release=()=>resolve(Response.json({operationId:bodies[0].operationId,status:'submitted'}))});
      }
      if(String(url).includes('payment-operations'))return new Response('{}',{status:404});
      return Response.json({owner,chainId:400,vault:'0x660d0E2046A8c76e05C742BB55405cf84b98453b',symbol:'MEC',asset:'0x0000000000000000000000000000000000000000',decimals:18,payee:{payoutAddress:recipient,active:true,version:'1'}});
    };
    // An invoice draft from earlier in this tab is restored on load.
    sessionStorage.setItem(jobKey,JSON.stringify({operationId:'22222222-2222-4222-8222-222222222222',documentText:'Sample PRIVATE invoice text',proposalInput:{},savedAt:Date.now()}));
    createRoot(document.getElementById('app')).render(React.createElement(PaymentConsole,{address:owner}));
    const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const set=(input,value)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));};
    const reference=()=>document.querySelector('input[placeholder="e.g. INV-0042"]');
    const dialogOpen=()=>Boolean(document.querySelector('[role="alertdialog"][data-open]'));
    (async()=>{try{
      await wait(400);
      if(!document.querySelector('textarea').value.includes('PRIVATE'))throw Error('invoice draft from this tab not restored');
      const inputs=document.querySelectorAll('input'); set(inputs[0],payee); set(document.querySelector('input[inputmode="decimal"]'),'0.0001');
      if(!document.body.textContent.includes('Amount (MEC)'))throw Error('amount label omits the asset symbol');
      if(document.querySelector('label[for="'+reference().id+'"]').textContent.trim()!=='Invoice reference')throw Error('invoice reference label wrong or still optional');
      await wait(700); document.querySelector('form').requestSubmit(); await wait(100);
      if(dialogOpen())throw Error('payment review opened without an invoice reference');
      if(submissions!==0)throw Error('request sent without an invoice reference');
      if(reference().getAttribute('aria-invalid')!=='true')throw Error('reference not marked invalid');
      const inline=[...document.querySelectorAll('[role="alert"]')].map(x=>x.textContent).join(' ');
      if(!inline.includes('Enter the invoice reference'))throw Error('no inline reference message: '+inline);
      set(reference(),'   '); document.querySelector('form').requestSubmit(); await wait(100);
      if(dialogOpen())throw Error('payment review opened with a blank invoice reference');
      set(reference(),' INV-7 '); await wait(50);
      if(document.body.textContent.includes('Enter the invoice reference'))throw Error('inline message kept after typing');
      document.querySelector('form').requestSubmit(); await wait(100);
      const button=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('Confirm payment request'));
      if(!button)throw Error('payment review did not open');
      if(!document.querySelector('[role="alertdialog"]').textContent.includes('INV-7'))throw Error('review omits the invoice reference');
      // An invoice draft saved in this tab (typing the supplier above already
      // dropped the one restored on load). Submitting the payment removes it.
      sessionStorage.setItem(jobKey,JSON.stringify({operationId:'22222222-2222-4222-8222-222222222222',documentText:'Sample PRIVATE invoice text',proposalInput:{},savedAt:Date.now(),jobId:'job-1'}));
      button.click();
      for(let i=0;i<40 && dialogOpen();i++)await wait(50);
      if(dialogOpen()||submissions!==1)throw Error('dialog open or request missing');
      if(bodies[0].invoiceReference!=='INV-7')throw Error('request body lacks the invoice reference: '+JSON.stringify(bodies[0]));
      if(!sessionStorage.getItem(jobKey))throw Error('draft removed before the payment was recorded');
      release(); await wait(300);
      if(sessionStorage.getItem(jobKey))throw Error('invoice draft kept after the payment was submitted');
      if(JSON.stringify(localStorage).includes('PRIVATE'))throw Error('invoice text written to localStorage');
      document.getElementById('result').textContent='PASS';
    }catch(error){document.getElementById('result').textContent='FAIL: '+error.message}})();
  `;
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
    await new Promise((resolveListen) =>
      server.listen(0, "127.0.0.1", resolveListen),
    );
    try {
      const output = await new Promise((resolveProcess, reject) => {
        const child = spawn(
          browser,
          [
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-extensions",
            "--virtual-time-budget=8000",
            `--user-data-dir=${mkdtempSync(join(tmpdir(), "guardian-dialog-test-"))}`,
            "--dump-dom",
            `http://127.0.0.1:${server.address().port}/`,
          ],
          { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
        );
        let stdout = "";
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          context.signal.removeEventListener("abort", abort);
          if (error) {
            if (process.platform === "win32" && child.pid) {
              const cleanup = spawn(
                "taskkill.exe",
                ["/pid", String(child.pid), "/t", "/f"],
                { windowsHide: true, stdio: "ignore" },
              );
              cleanup.on("error", () => child.kill());
              cleanup.unref();
            } else child.kill();
            child.stdout.destroy();
            child.unref();
            reject(error);
          } else resolveProcess(value);
        };
        const abort = () => finish(new Error("Browser test cancelled"));
        const timer = setTimeout(
          () => finish(new Error("Browser test exceeded its time limit")),
          90000,
        );
        context.signal.addEventListener("abort", abort, { once: true });
        if (context.signal.aborted) abort();
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.on("error", (error) => finish(error));
        child.on("close", (code) =>
          code === 0
            ? finish(null, stdout)
            : finish(new Error(`Browser exited ${code}`)),
        );
      });
      assert.equal(output.match(/<pre id="result"[^>]*>([^<]+)/)?.[1], "PASS");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
);
