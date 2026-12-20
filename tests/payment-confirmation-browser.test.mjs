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

const browser = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);

test(
  "payment review closes immediately when submission starts",
  { skip: !browser, timeout: 105000 },
  async (context) => {
    const entry = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { PaymentConsole } from './web/app/owner/payment-console.jsx';
    const owner='0x4110B283ff6B1be31c48FcaB84F47512Ed7ab554';
    const recipient='0xD6678D08b2394dDDB3caC8e37757A5C84529c457';
    const payee='0x336f5c330b503043a213dfd3697a50aefee9af53c99094347f4c8d41c5f7dff9';
    let submissions=0;
    window.fetch=async (url,opts={})=>{
      if(opts.method==='POST') {submissions++;return new Promise(()=>{});}
      if(String(url).includes('payment-operations'))return new Response('{}',{status:404});
      return Response.json({owner,chainId:400,vault:'0x660d0E2046A8c76e05C742BB55405cf84b98453b',symbol:'MEC',asset:'0x0000000000000000000000000000000000000000',decimals:18,payee:{payoutAddress:recipient,active:true,version:'1'}});
    };
    createRoot(document.getElementById('app')).render(React.createElement(PaymentConsole,{address:owner}));
    const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const set=(input,value)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));};
    (async()=>{try{
      await wait(400); const inputs=document.querySelectorAll('input'); set(inputs[0],payee); await wait(100); set(document.querySelector('input[inputmode="decimal"]'),'0.0001');
      set([...document.querySelectorAll('label')].find(x=>x.textContent.includes('What is this payment for')).querySelector('input'),'Manual invoice');
      await wait(700); document.querySelector('form').requestSubmit(); await wait(100);
      const button=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('Confirm payment request'));
      if(!button)throw Error('payment review did not open');button.click();
      for(let i=0;i<40 && document.querySelector('[role="alertdialog"][data-open]');i++)await wait(50);
      const dialog=document.querySelector('[role="alertdialog"]');
      document.getElementById('result').textContent=(!dialog?.hasAttribute('data-open') && submissions===1)?'PASS':'FAIL: dialog open or request missing';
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
            "--virtual-time-budget=5000",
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
