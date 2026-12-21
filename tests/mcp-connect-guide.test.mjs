import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  PACKAGE_SPEC,
  PRODUCTION_ORIGIN,
  mcpGuideCommands,
  originFlag,
} from "../web/app/owner/mcp-connect-guide.mjs";

const staging = "https://guardian-verifier-staging.abbasbhp787.workers.dev";

test("the guide pins the version that packages/guardian-agent-mcp publishes", () => {
  const { version } = JSON.parse(
    readFileSync(
      new URL("../packages/guardian-agent-mcp/package.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(PACKAGE_SPEC, `guardian-agent-mcp@${version}`);
});

test("production commands need no --origin flag", () => {
  const c = mcpGuideCommands(PRODUCTION_ORIGIN);
  assert.equal(c.install, `npx -y ${PACKAGE_SPEC} install`);
  assert.equal(c.installConfirm, `npx -y ${PACKAGE_SPEC} install --yes`);
  assert.equal(c.login, `npx -y ${PACKAGE_SPEC} login`);
  assert.equal(
    c.loginPayments,
    `npx -y ${PACKAGE_SPEC} login --scopes status,proposals,payments`,
  );
  assert.equal(c.logout, `npx -y ${PACKAGE_SPEC} logout`);
  assert.equal(
    c.claudeCode,
    `claude mcp add --scope user guardian -- npx -y ${PACKAGE_SPEC} serve`,
  );
  assert.deepEqual(JSON.parse(c.config), {
    mcpServers: {
      guardian: { command: "npx", args: ["-y", PACKAGE_SPEC, "serve"] },
    },
  });
});

test("another Guardian deployment adds its origin to every command", () => {
  const c = mcpGuideCommands(staging);
  assert.equal(c.login, `npx -y ${PACKAGE_SPEC} login --origin ${staging}`);
  assert.equal(c.logout, `npx -y ${PACKAGE_SPEC} logout --origin ${staging}`);
  assert.match(c.loginPayments, /--origin https:\/\/guardian-verifier-staging/);
  assert.deepEqual(JSON.parse(c.config).mcpServers.guardian.args, [
    "-y",
    PACKAGE_SPEC,
    "serve",
    "--origin",
    staging,
  ]);
  assert.match(c.claudeCode, /serve --origin https:\/\//);
  // The install command only edits local configuration.
  assert.equal(c.install, `npx -y ${PACKAGE_SPEC} install`);
});

test("local development origins are allowed on loopback only", () => {
  assert.equal(
    originFlag("http://127.0.0.1:3000"),
    " --origin http://127.0.0.1:3000",
  );
  assert.equal(
    originFlag("http://localhost:3000"),
    " --origin http://localhost:3000",
  );
  assert.equal(originFlag("http://example.com"), "");
});

test("a malformed or unsafe origin never reaches a command", () => {
  for (const bad of [
    "",
    undefined,
    null,
    42,
    "not a url",
    "javascript:alert(1)",
    "ftp://example.com",
    "https://user:pass@example.com",
    "https://example.com/path",
    "https://example.com/?q=1",
    "https://example.com/#x",
    "https://example.com; rm -rf /",
  ]) {
    assert.equal(originFlag(bad), "", `accepted ${String(bad)}`);
    const c = mcpGuideCommands(bad);
    assert.ok(!c.login.includes("--origin"), `command carried ${String(bad)}`);
    assert.ok(
      !/[;&|`$]/.test(
        Object.values(c)
          .join("\n")
          .replace(/[{}"[\],:]/g, "")
          .replace(/--scope user/, ""),
      ),
      `shell metacharacter for ${String(bad)}`,
    );
  }
});

test("the guide text never contains a key, token or private value", () => {
  const all = Object.values(mcpGuideCommands(staging)).join("\n");
  assert.ok(!/gak_[A-Za-z0-9_-]{20,}/.test(all));
  assert.ok(!/0x[0-9a-fA-F]{64}/.test(all));
  assert.ok(!/(private|secret)/i.test(all));
});
