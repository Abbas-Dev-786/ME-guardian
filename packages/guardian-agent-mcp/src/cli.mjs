#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  createConnectionManager,
  incompleteLegacyError,
  legacyEnvState,
  normalizeScopes,
} from "./connection.mjs";
import { createGuardianMcpServer } from "./mcp.mjs";
import { defaultProfileDir } from "./secret-store.mjs";

// Guardian agent MCP command line.
//
//   guardian-agent-mcp [serve]              stdio MCP server
//   guardian-agent-mcp login [--origin URL] [--scopes a,b] [--no-browser]
//   guardian-agent-mcp status [--json]
//   guardian-agent-mcp logout
//   guardian-agent-mcp install|uninstall [--harness ID] [--scope personal|project] [--yes]
//
// `serve` writes nothing to stdout except MCP messages. Legacy environment
// configuration (GUARDIAN_URL, GUARDIAN_VAULT, GUARDIAN_CREDENTIAL and
// GUARDIAN_AGENT_KEY or GUARDIAN_AGENT_KEY_FILE, optional GUARDIAN_CHAIN_ID)
// still works as before. Without it the server starts signed out and offers
// guardian_login. Keys and tokens are never logged.

const USAGE = `Guardian agent MCP

Usage:
  guardian-agent-mcp [serve]       Run the MCP server on stdio (default)
  guardian-agent-mcp login         Connect this computer to a Guardian vault
        [--origin URL] [--scopes status,proposals,payments] [--no-browser]
  guardian-agent-mcp status        Show the connection [--json]
  guardian-agent-mcp logout        Disconnect this installation (keeps the signer key)
  guardian-agent-mcp install       Add Guardian to an agent app's MCP config
        [--harness claude-code|cursor|kiro|codex] [--scope personal|project] [--yes]
  guardian-agent-mcp uninstall     Remove it again (same options)
  guardian-agent-mcp --help | --version

Origin: --origin, else GUARDIAN_URL, else the default Guardian deployment.
`;

class UsageError extends Error {}

function packageVersion() {
  return JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ).version;
}

export function parseArgs(argv) {
  const out = { command: null, flags: {} };
  const valued = new Set(["origin", "scopes", "harness", "scope"]);
  const booleans = new Set(["no-browser", "json", "yes", "help", "version"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h") out.flags.help = true;
    else if (arg === "-v") out.flags.version = true;
    else if (arg === "-y") out.flags.yes = true;
    else if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
      if (booleans.has(name)) out.flags[name] = true;
      else if (valued.has(name)) {
        const value = inline ?? argv[++i];
        if (value === undefined || value.startsWith("--"))
          throw new UsageError(`--${name} needs a value`);
        out.flags[name] = value;
      } else throw new UsageError(`Unknown option --${name}`);
    } else if (!out.command) out.command = arg;
    else throw new UsageError(`Unexpected argument ${arg}`);
  }
  return out;
}

export function openInBrowser(url, { platform = process.platform } = {}) {
  // No shell: the URL is passed as one argument.
  const [cmd, args] =
    platform === "win32"
      ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { windowsHide: true }, (error) =>
      error ? reject(error) : resolve(),
    ),
  );
}

async function confirm(question, { stdin, stdout }) {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

// Builds the manager for the login, status and logout commands. GUARDIAN_URL
// alone only selects the origin here, it is not a legacy configuration.
async function buildConnection({ flags, env, deps, log }) {
  const legacy = legacyEnvState(env);
  if (legacy.mode === "legacy")
    return createConnectionManager({ env, createAgent: deps.createAgent, log });
  const { createProfileStore, normalizeOrigin, DEFAULT_ORIGIN } =
    deps.profile ?? (await import("./profile.mjs"));
  const { createPairingClient } =
    deps.pairing ?? (await import("./pairing.mjs"));
  const urlOnly =
    legacy.mode === "partial" &&
    env.GUARDIAN_URL &&
    legacy.missing.length === 3;
  const origin = normalizeOrigin(
    flags.origin || env.GUARDIAN_URL || DEFAULT_ORIGIN,
  );
  const managerEnv = urlOnly ? { ...env, GUARDIAN_URL: "" } : env;
  const profileStore = deps.profileStore ?? createProfileStore({ origin });
  const pairing =
    deps.pairingClient ??
    createPairingClient({ origin, version: packageVersion() });
  return createConnectionManager({
    env: managerEnv,
    profileStore,
    pairing,
    createAgent: deps.createAgent,
    openBrowser: deps.openBrowser ?? openInBrowser,
    now: deps.now,
    log,
    sleep: deps.sleep,
  });
}

function printStatus(status, stdout) {
  const rows = [
    ["State", status.state],
    ["Mode", status.mode],
    ["Origin", status.origin],
    ["Vault", status.vault],
    ["Chain", status.chainId],
    ["Mandate", status.mandateId],
    ["Signer", status.signer],
    ["Scopes", status.scopes?.join(", ")],
    ["Expires", status.expiresAt],
    [
      "Storage",
      status.storage
        ? `${status.storage.kind}${status.storage.persistent ? "" : " (session only)"}`
        : undefined,
    ],
    ["Live check", typeof status.live === "object" ? "valid" : status.live],
    ["Sign-in link", status.pending?.verificationUrl],
    ["Pairing code", status.pending?.humanCode],
  ];
  for (const [label, value] of rows)
    if (value !== undefined && value !== null && value !== "")
      stdout.write(`${label.padEnd(13)}${value}\n`);
  if (status.storageWarning)
    stdout.write(`Warning: ${status.storageWarning}\n`);
  if (status.message) stdout.write(`${status.message}\n`);
}

async function runLogin({ flags, env, io, deps }) {
  const { stdout, stderr, stdin } = io;
  const scopes = normalizeScopes(
    flags.scopes
      ? flags.scopes
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
  );
  const connection = await buildConnection({
    flags,
    env,
    deps,
    log: (m) => stderr.write(`${m}\n`),
  });
  const interactive = Boolean(
    (deps.isInteractive ?? (() => stdin.isTTY && stdout.isTTY))(),
  );
  const result = await connection.login({ scopes, openBrowser: false });
  if (result.error) {
    stderr.write(`Login failed (${result.error}): ${result.message}\n`);
    return 1;
  }
  if (result.state === "connected") {
    stdout.write("Already connected.\n");
    printStatus(result, stdout);
    return 0;
  }
  stdout.write(
    `Open this link to approve the sign-in:\n  ${result.verificationUrl}\n`,
  );
  stdout.write(
    `Pairing code: ${result.humanCode}\nSigner:       ${result.signer}\n`,
  );
  stdout.write(`Scopes:       ${scopes.join(", ")}\n`);
  stdout.write("Check that the code and signer match before you approve.\n");
  if (result.storageWarning)
    stdout.write(`Warning: ${result.storageWarning}\n`);
  if (interactive && !flags["no-browser"]) {
    if (
      await confirm("Open the link in your browser now?", { stdin, stdout })
    ) {
      try {
        await (deps.openBrowser ?? openInBrowser)(result.verificationUrl);
      } catch {
        stdout.write("Could not open the browser. Open the link yourself.\n");
      }
    }
  }
  stdout.write("Waiting for approval... (Ctrl+C to cancel)\n");
  const onSigint = () => {
    connection.cancelLogin().finally(() => process.exit(130));
  };
  if (!deps.noSignalHandlers) process.once("SIGINT", onSigint);
  // Polling timers are unref'd so a serving MCP process can exit. The login
  // command must stay alive until the attempt ends.
  const keepAlive = setInterval(() => {}, 1000);
  let outcome;
  try {
    outcome = await connection.waitForLogin();
  } finally {
    clearInterval(keepAlive);
    if (!deps.noSignalHandlers) process.off("SIGINT", onSigint);
  }
  if (outcome?.state === "connected") {
    stdout.write("Connected.\n");
    printStatus(await connection.status(), stdout);
    return 0;
  }
  stderr.write(
    `Sign-in did not complete: ${outcome?.state ?? "unknown"}${outcome?.message ? ` (${outcome.message})` : ""}\n`,
  );
  return 1;
}

async function runInstall({ command, flags, io, deps }) {
  const { stdout, stderr, stdin } = io;
  const installer = deps.installer ?? (await import("./installer.mjs"));
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const cwd = deps.cwd ?? process.cwd();
  if (!flags.harness) {
    const found = installer.detectHarnesses({ cwd, home, platform });
    stderr.write(
      `Choose an app with --harness (${installer.HARNESSES.map((h) => h.id).join(", ")}).\n`,
    );
    if (found.length)
      stderr.write(`Detected here: ${found.map((f) => f.id).join(", ")}\n`);
    return 1;
  }
  const options = {
    harness: flags.harness,
    scope: flags.scope || "personal",
    cwd,
    home,
    platform,
  };
  const plan =
    command === "install"
      ? installer.planInstall({
          ...options,
          packageSpec:
            deps.packageSpec ?? `guardian-agent-mcp@${packageVersion()}`,
        })
      : installer.planRemoval(options);
  for (const warning of plan.warnings ?? [])
    stdout.write(`Warning: ${warning}\n`);
  stdout.write(
    `File: ${plan.path}${plan.existed ? "" : " (will be created)"}\n`,
  );
  if (!plan.changed) {
    stdout.write("No change needed.\n");
    return 0;
  }
  stdout.write(`${plan.diff}\n`);
  const interactive = Boolean(
    (deps.isInteractive ?? (() => stdin.isTTY && stdout.isTTY))(),
  );
  if (!flags.yes) {
    if (!interactive) {
      stderr.write(
        "Nothing was written. Re-run with --yes to apply this change.\n",
      );
      return 1;
    }
    if (!(await confirm("Write this change?", { stdin, stdout }))) {
      stdout.write("Nothing was written.\n");
      return 1;
    }
  }
  const applied = await installer.applyPlan(plan);
  stdout.write(
    `${command === "install" ? "Installed" : "Removed"}: ${applied.path}${applied.backupPath ? ` (backup: ${applied.backupPath})` : ""}\n`,
  );
  if (command === "install")
    stdout.write(
      "Restart the app, then ask your agent to run guardian_login (or run: guardian-agent-mcp login).\n",
    );
  return 0;
}

async function runServe({ flags, env, io, deps }) {
  const version = packageVersion();
  const log = (m) => io.stderr.write(`${m}\n`);
  // Fail fast on incomplete or invalid legacy configuration, never fall back.
  const legacy = legacyEnvState(env);
  if (legacy.mode === "partial") throw incompleteLegacyError(legacy.missing);
  const connection = await buildConnection({ flags, env, deps, log });
  const resolved = await connection.resolve();
  // Saved proposals live beside the profile. An injected profile store (tests)
  // keeps them in memory unless a directory is injected too.
  const proposalsDir =
    deps.proposalsDir ??
    (deps.profileStore ? undefined : defaultProfileDir({ env }));
  const server = createGuardianMcpServer({ connection, version, proposalsDir });
  await (deps.transport
    ? server.connect(deps.transport)
    : server.connect(new StdioServerTransport()));
  log(
    resolved.mode === "legacy"
      ? `Guardian agent MCP server ${version} ready for vault ${resolved.agent.vault}`
      : `Guardian agent MCP server ${version} ready (${resolved.status.state}). Use guardian_login to connect.`,
  );
  return null; // keep running
}

export async function main(
  argv = process.argv.slice(2),
  { env = process.env, io = process, deps = {} } = {},
) {
  const stdio = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    stdin: io.stdin ?? process.stdin,
  };
  let argvCommand = null;
  try {
    const { command, flags } = parseArgs(argv);
    argvCommand = command;
    if (flags.help || command === "help") {
      stdio.stdout.write(USAGE);
      return 0;
    }
    if (flags.version) {
      stdio.stdout.write(`${packageVersion()}\n`);
      return 0;
    }
    const ctx = { flags, env, io: stdio, deps };
    switch (command ?? "serve") {
      case "serve":
        return await runServe(ctx);
      case "login":
        return await runLogin(ctx);
      case "status": {
        const connection = await buildConnection({
          ...ctx,
          log: (m) => stdio.stderr.write(`${m}\n`),
        });
        const status = await connection.status();
        if (flags.json)
          stdio.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
        else printStatus(status, stdio.stdout);
        return 0;
      }
      case "logout": {
        const connection = await buildConnection({
          ...ctx,
          log: (m) => stdio.stderr.write(`${m}\n`),
        });
        const result = await connection.logout();
        if (result.error) {
          stdio.stderr.write(`${result.message}\n`);
          return 1;
        }
        stdio.stdout.write(
          `${result.alreadySignedOut ? "Already signed out." : result.message}\nRemote revocation: ${result.remoteRevocation}\n${result.note}\n`,
        );
        return 0;
      }
      case "install":
      case "uninstall":
        return await runInstall({ ...ctx, command });
      default:
        throw new UsageError(`Unknown command ${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      stdio.stderr.write(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    const serving = !argvCommand || argvCommand === "serve";
    stdio.stderr.write(
      serving
        ? `Guardian agent MCP server could not start: ${error.message}\n`
        : `${error.message}\n`,
    );
    return 1;
  }
}

const isMain = (() => {
  try {
    return (
      process.argv[1] &&
      pathToFileURL(realpathSync(process.argv[1])).href ===
        pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
})();

if (isMain) {
  const code = await main();
  if (code !== null) process.exit(code);
}
