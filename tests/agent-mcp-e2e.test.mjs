import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recoverMessageAddress } from "viem";

// Real CLI process, real profile and secret store (temp HOME), fake pairing server.
const cli = new URL(
  "../packages/guardian-agent-mcp/src/cli.mjs",
  import.meta.url,
).pathname.replace(/^\/([A-Za-z]:)/, "$1");
// Each CLI call is a separate process, so the test needs a persistent OS secret
// store. A Linux runner without secret-tool only has the session-only fallback.
const skipReason =
  process.platform === "linux" && spawnSync("secret-tool", ["--version"]).error
    ? "no persistent secret store (secret-tool) on this runner"
    : false;
const credential = `gak_${"A".repeat(43)}`;
const deviceCode = "D".repeat(40);

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

test(
  "login, status and logout through the real CLI against a local pairing server",
  { skip: skipReason },
  async () => {
    const home = mkdtempSync(join(tmpdir(), "guardian-mcp-e2e-"));
    const state = { polls: 0, signer: "", revoked: false, bearerOk: false };
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        const json = body ? JSON.parse(body) : {};
        const send = (value, status = 200) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(value));
        };
        const origin = `http://127.0.0.1:${server.address().port}`;
        const vault = `0x${"1".repeat(40)}`;
        const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
        if (req.url === "/api/mcp/pair/start") {
          state.signer = json.signer;
          return send({
            deviceCode,
            humanCode: "ABCD-1234",
            verificationUrl: `${origin}/connect/mcp`,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            intervalSeconds: 1,
          });
        }
        if (req.url === "/api/mcp/pair/exchange") {
          if (!json.signature) {
            state.polls += 1;
            return state.polls < 2
              ? send({ status: "pending", intervalSeconds: 1 })
              : send({
                  status: "challenge",
                  challenge: { message: "guardian-test-challenge" },
                });
          }
          const recovered = await recoverMessageAddress({
            message: "guardian-test-challenge",
            signature: json.signature,
          });
          if (recovered.toLowerCase() !== state.signer.toLowerCase())
            return send({ error: "bad signature", code: "bad_signature" }, 400);
          return send({
            status: "approved",
            credential,
            vault,
            chainId: 400,
            mandateId: "3",
            scopes: ["status"],
            credentialId: "cid-1",
            expiresAt,
          });
        }
        if (req.url === "/api/v1/agent/connection") {
          state.bearerOk = req.headers.authorization === `Bearer ${credential}`;
          return send({
            vault,
            chainId: 400,
            mandateId: "3",
            signer: state.signer,
            scopes: ["status"],
            expiresAt,
            status: "active",
          });
        }
        if (req.url === "/api/v1/agent/disconnect") {
          state.revoked = true;
          return send({ revoked: true });
        }
        return send({ error: "not found" }, 404);
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      XDG_CONFIG_HOME: home,
    };
    for (const key of Object.keys(env))
      if (key.startsWith("GUARDIAN_")) delete env[key];
    const run = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [cli, ...args], { env });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
    try {
      const login = await run(["login", "--origin", origin, "--no-browser"]);
      assert.equal(login.code, 0, login.stderr);
      assert.match(login.stdout, /ABCD-1234/);

      const status = await run(["status", "--origin", origin, "--json"]);
      const parsed = JSON.parse(status.stdout);
      assert.equal(parsed.state, "connected");
      assert.equal(parsed.mandateId, "3");
      assert.equal(state.bearerOk, true);

      const output =
        login.stdout + login.stderr + status.stdout + status.stderr;
      assert.ok(!output.includes(credential) && !output.includes(deviceCode));

      const logout = await run(["logout", "--origin", origin]);
      assert.equal(logout.code, 0, logout.stderr);
      assert.equal(state.revoked, true);
      assert.equal(
        JSON.parse((await run(["status", "--origin", origin, "--json"])).stdout)
          .state,
        "signed_out",
      );

      for (const file of walk(home)) {
        const text = readFileSync(file, "utf8");
        assert.ok(!text.includes(credential), `${file} holds the credential`);
        assert.ok(!/0x[0-9a-f]{64}\b/i.test(text), `${file} holds a raw key`);
      }
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
