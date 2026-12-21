import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Packs the package exactly as `npm publish` would, unpacks it, and starts the
// packed CLI with an empty user profile. A module missing from the package's
// `files` list fails here, not on a user's machine.
const root = resolve(import.meta.dirname, "..");
const expectedTools = [
  "confirm_pending_payment",
  "guardian_login",
  "guardian_logout",
  "guardian_status",
  "list_pending_payments",
  "payment_status",
  "prepare_proposal",
  "request_payment",
  "supplier_status",
  "vault_summary",
  "verify_receipt",
];

test("the packed package starts signed out on an empty profile and lists its tools", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "guardian-mcp-pack-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const pack = spawnSync(
    npm,
    [
      "pack",
      "--workspace",
      "guardian-agent-mcp",
      "--pack-destination",
      work,
      "--json",
    ],
    { cwd: root, encoding: "utf8", shell: process.platform === "win32" },
  );
  assert.equal(pack.status, 0, pack.stderr);
  const [{ filename, files }] = JSON.parse(pack.stdout);
  const paths = files.map((file) => file.path);
  for (const required of [
    "src/cli.mjs",
    "src/connection.mjs",
    "src/installer.mjs",
    "src/pairing.mjs",
    "src/profile.mjs",
    "src/proposals.mjs",
    "src/secret-store.mjs",
    "README.md",
  ])
    assert.ok(paths.includes(required), `${required} is not packed`);
  assert.ok(
    !paths.some(
      (path) => path.startsWith("tests/") || /\.(env|key|pem)$/.test(path),
    ),
    "tests or secrets are packed",
  );

  const extract = spawnSync("tar", ["-xzf", join(work, filename), "-C", work], {
    encoding: "utf8",
  });
  assert.equal(extract.status, 0, extract.stderr);
  assert.ok(existsSync(join(work, "package", "src", "cli.mjs")));
  // The package's own dependencies resolve from the repository install, so the
  // test needs no network.
  symlinkSync(
    join(root, "node_modules"),
    join(work, "package", "node_modules"),
    "junction",
  );

  const home = join(work, "home");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    XDG_CONFIG_HOME: home,
  };
  for (const key of Object.keys(env))
    if (key.startsWith("GUARDIAN_")) delete env[key];
  const cli = join(work, "package", "src", "cli.mjs");

  const version = spawnSync(process.execPath, [cli, "--version"], {
    env,
    encoding: "utf8",
  });
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);

  const client = new Client({ name: "pack-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [cli, "serve"],
      env,
      stderr: "pipe",
    }),
  );
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), expectedTools);

  const status = await client.callTool({
    name: "guardian_status",
    arguments: {},
  });
  assert.equal(status.structuredContent.state, "signed_out");
  const blocked = await client.callTool({
    name: "vault_summary",
    arguments: {},
  });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.error, "login_required");
  // Discovery and a signed-out status call create no profile, key or secret.
  assert.ok(
    !existsSync(home) || readdirSync(home).length === 0,
    "signed-out use wrote to the profile",
  );
});
