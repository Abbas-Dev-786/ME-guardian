#!/usr/bin/env node
// Sits between an AI assistant's MCP client and the guardian-agent-mcp server
// and writes every MCP message, in both directions, to a JSON Lines file. The
// messages pass through unchanged. This gives a record of which tools the
// assistant chose and what it sent, independent of the assistant's own logs.
//
// The MCP client starts this file instead of the server. Configuration comes
// from the environment the client passes (session.mjs setup writes it):
//   GUARDIAN_MCP_LOG      the JSON Lines file to append to
//   GUARDIAN_MCP_PACKAGE  npm package to run, for example guardian-agent-mcp@2.1.0
//                         or a .tgz from npm pack, or "source" for
//                         packages/guardian-agent-mcp in this repository
// The GUARDIAN_* variables the server needs are passed through to it. The
// agent key and credential never appear in MCP messages, so they are never
// logged. Only MCP messages go to stdout.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const log = process.env.GUARDIAN_MCP_LOG;
const pkg = process.env.GUARDIAN_MCP_PACKAGE || "source";
if (!log) {
  console.error("Set GUARDIAN_MCP_LOG to the file the proxy should write");
  process.exit(1);
}

const session = `${new Date().toISOString()}#${process.pid}`;
const write = (from, message) =>
  appendFileSync(
    log,
    JSON.stringify({ at: new Date().toISOString(), session, from, message }) +
      "\n",
  );

const source = fileURLToPath(
  new URL("../../packages/guardian-agent-mcp/src/cli.mjs", import.meta.url),
);
// npx is a .cmd file on Windows, which Node only starts through a shell, so
// the npm form is one command line. The package spec is checked to hold no
// shell metacharacters. --package also accepts a local .tgz from npm pack.
if (pkg !== "source" && !/^[\w@./:\\~-]+$/.test(pkg)) {
  console.error(`GUARDIAN_MCP_PACKAGE has unexpected characters: ${pkg}`);
  process.exit(1);
}
write("proxy", { started: pkg === "source" ? "repository source" : pkg });
const options = { stdio: ["pipe", "pipe", "inherit"], env: process.env };
const child =
  pkg === "source"
    ? spawn(process.execPath, [source], options)
    : spawn(`npx -y --package=${pkg} guardian-agent-mcp`, {
        ...options,
        shell: true,
      });

// MCP over stdio is newline-delimited JSON. Lines are logged as they complete;
// the bytes are forwarded as they arrive.
function tee(from) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk.toString("utf8");
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      try {
        write(from, JSON.parse(line));
      } catch {
        write(from, { unparsed: line });
      }
    }
  };
}

const fromClient = tee("client");
const fromServer = tee("server");
process.stdin.on("data", (chunk) => {
  fromClient(chunk);
  child.stdin.write(chunk);
});
process.stdin.on("end", () => child.stdin.end());
child.stdout.on("data", (chunk) => {
  fromServer(chunk);
  process.stdout.write(chunk);
});
child.on("exit", (code, signal) => {
  write("proxy", { exited: code, signal });
  process.exit(code ?? 1);
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => child.kill(signal));
