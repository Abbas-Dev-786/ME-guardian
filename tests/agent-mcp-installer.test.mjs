import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_PACKAGE_SPEC,
  HARNESSES,
  InstallerError,
  applyPlan,
  detectHarnesses,
  planInstall,
  planRemoval,
} from "../packages/guardian-agent-mcp/src/installer.mjs";

const SPEC = "guardian-agent-mcp@9.9.9";
const ENTRY = { command: "npx", args: ["-y", SPEC, "serve"] };
// Cursor documents `type` as required for local command servers.
const CURSOR_ENTRY = { type: "stdio", ...ENTRY };

// In-memory filesystem with the same shape the installer injects.
function memoryFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const calls = [];
  return {
    files,
    calls,
    readFile: (file) => {
      if (!files.has(file))
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return files.get(file);
    },
    exists: (file) => files.has(file),
    deps: {
      readFile: async (file) => {
        if (!files.has(file))
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return files.get(file);
      },
      exists: (file) => files.has(file),
      mkdir: async (dir) => void calls.push(["mkdir", dir]),
      copyFile: async (from, to) => {
        calls.push(["copyFile", from, to]);
        files.set(to, files.get(from));
      },
      writeFile: async (file, text) => {
        calls.push(["writeFile", file]);
        files.set(file, text);
      },
      rename: async (from, to) => {
        calls.push(["rename", from, to]);
        files.set(to, files.get(from));
        files.delete(from);
      },
      unlink: async (file) => void files.delete(file),
      stat: async () => ({ mode: 0o100644 }),
      realpath: async (file) => file,
      now: () => Date.UTC(2026, 11, 21, 10, 0, 0),
    },
  };
}

const POSIX_HOME = "/home/ana";
const POSIX_CWD = "/work/repo";

function plan(fs, options) {
  return planInstall({
    home: POSIX_HOME,
    cwd: POSIX_CWD,
    platform: "linux",
    packageSpec: SPEC,
    readFile: fs.readFile,
    exists: fs.exists,
    ...options,
  });
}

test("harness list pins only verified ids and formats", () => {
  assert.deepEqual(
    HARNESSES.map((h) => [h.id, h.format, h.scopes]),
    [
      ["claude-code", "json", ["project"]],
      ["cursor", "json", ["personal", "project"]],
      ["kiro", "json", ["personal", "project"]],
      ["codex", "toml", ["personal", "project"]],
    ],
  );
});

test("scope paths per platform", () => {
  const cases = [
    [
      "win32",
      "C:\\Users\\Ana",
      "C:\\work\\repo",
      {
        "cursor personal": "C:\\Users\\Ana\\.cursor\\mcp.json",
        "cursor project": "C:\\work\\repo\\.cursor\\mcp.json",
        "kiro personal": "C:\\Users\\Ana\\.kiro\\settings\\mcp.json",
        "kiro project": "C:\\work\\repo\\.kiro\\settings\\mcp.json",
        "codex personal": "C:\\Users\\Ana\\.codex\\config.toml",
        "codex project": "C:\\work\\repo\\.codex\\config.toml",
        "claude-code project": "C:\\work\\repo\\.mcp.json",
      },
    ],
    [
      "darwin",
      "/Users/ana",
      "/work/repo",
      {
        "cursor personal": "/Users/ana/.cursor/mcp.json",
        "kiro personal": "/Users/ana/.kiro/settings/mcp.json",
        "codex personal": "/Users/ana/.codex/config.toml",
        "codex project": "/work/repo/.codex/config.toml",
        "claude-code project": "/work/repo/.mcp.json",
      },
    ],
    [
      "linux",
      "/home/ana",
      "/work/repo",
      {
        "cursor project": "/work/repo/.cursor/mcp.json",
        "kiro project": "/work/repo/.kiro/settings/mcp.json",
        "codex personal": "/home/ana/.codex/config.toml",
      },
    ],
  ];
  for (const [platform, home, cwd, expected] of cases) {
    for (const [key, file] of Object.entries(expected)) {
      const [harness, scope] = key.split(" ");
      const result = planInstall({
        harness,
        scope,
        home,
        cwd,
        platform,
        packageSpec: SPEC,
        readFile: () => "",
        exists: () => false,
      });
      assert.equal(result.path, file, `${platform} ${key}`);
    }
  }
});

test("claude-code personal scope is not installable and names the manual command", () => {
  assert.throws(
    () => plan(memoryFs(), { harness: "claude-code", scope: "personal" }),
    (error) =>
      error instanceof InstallerError &&
      error.code === "unsupported_scope" &&
      /claude mcp add --scope user guardian -- npx -y guardian-agent-mcp@9\.9\.9 serve/.test(
        error.message,
      ),
  );
});

test("unknown harness and bad package spec are refused", () => {
  assert.throws(() => plan(memoryFs(), { harness: "vim", scope: "personal" }), {
    code: "unknown_harness",
  });
  assert.throws(
    () => plan(memoryFs(), { harness: "cursor", packageSpec: "x --evil" }),
    { code: "invalid_package_spec" },
  );
  assert.throws(
    () => plan(memoryFs(), { harness: "cursor", packageSpec: "-y" }),
    { code: "invalid_package_spec" },
  );
});

test("preview: missing file is created, nothing is written by planning", () => {
  const fs = memoryFs();
  const result = plan(fs, { harness: "cursor", scope: "personal" });
  assert.equal(result.existed, false);
  assert.equal(result.before, null);
  assert.equal(result.changed, true);
  assert.deepEqual(JSON.parse(result.after), {
    mcpServers: { guardian: CURSOR_ENTRY },
  });
  assert.match(
    result.diff,
    /^--- \/dev\/null\n\+\+\+ \/home\/ana\/\.cursor\/mcp\.json\n\+ \{/,
  );
  assert.match(result.diff, /\+ {5}"guardian": \{/);
  assert.equal(fs.calls.length, 0);
  assert.equal(fs.files.size, 0);
});

test("merge preserves unrelated servers, key order and indentation", () => {
  const original = `{
    "theme": "dark",
    "mcpServers": {
        "zeta": { "command": "z" },
        "alpha": { "command": "a", "args": ["1"] }
    },
    "tail": 1
}
`;
  const fs = memoryFs({ "/home/ana/.kiro/settings/mcp.json": original });
  const result = plan(fs, { harness: "kiro", scope: "personal" });
  assert.equal(result.changed, true);
  const parsed = JSON.parse(result.after);
  assert.deepEqual(Object.keys(parsed), ["theme", "mcpServers", "tail"]);
  assert.deepEqual(Object.keys(parsed.mcpServers), [
    "zeta",
    "alpha",
    "guardian",
  ]);
  assert.deepEqual(parsed.mcpServers.zeta, { command: "z" });
  assert.deepEqual(parsed.mcpServers.guardian, ENTRY);
  assert.ok(
    result.after.includes(
      '        "zeta": { "command": "z" },\n        "alpha": { "command": "a", "args": ["1"] },\n        "guardian": {\n            "command": "npx",',
    ),
    "inline objects and 4-space indent kept",
  );
  assert.ok(
    result.after.startsWith(original.slice(0, original.indexOf('"alpha"'))),
  );
  assert.ok(result.after.endsWith('    },\n    "tail": 1\n}\n'));
  assert.ok(
    result.diff.split("\n").filter((l) => l.startsWith("- ")).length <= 1,
    "only the line that gains a comma changes",
  );
});

test("tabs, CRLF and BOM are preserved", () => {
  const original =
    '\ufeff{\r\n\t"mcpServers": {\r\n\t\t"a": { "command": "a" }\r\n\t}\r\n}';
  const fs = memoryFs({ "/home/ana/.cursor/mcp.json": original });
  const result = plan(fs, { harness: "cursor", scope: "personal" });
  assert.ok(result.after.startsWith('\ufeff{\r\n\t"mcpServers"'));
  assert.ok(!/[^\r]\n/.test(result.after), "no bare LF");
  assert.ok(!result.after.endsWith("\n"), "no trailing newline added");
});

test("existing file without mcpServers gets one, other keys kept", () => {
  const fs = memoryFs({ "/work/repo/.mcp.json": '{"other": true}\n' });
  const result = plan(fs, { harness: "claude-code", scope: "project" });
  assert.deepEqual(JSON.parse(result.after), {
    other: true,
    mcpServers: { guardian: ENTRY },
  });
});

test("re-install is idempotent", async () => {
  const fs = memoryFs({
    "/home/ana/.cursor/mcp.json":
      '{\n  "mcpServers": {\n    "b": {"command": "b"}\n  }\n}\n',
  });
  const first = plan(fs, { harness: "cursor", scope: "personal" });
  await applyPlan(first, fs.deps);
  const second = plan(fs, { harness: "cursor", scope: "personal" });
  assert.equal(second.changed, false);
  assert.equal(second.diff, "");
  assert.equal(second.after, second.before);
  const result = await applyPlan(second, fs.deps);
  assert.equal(result.written, false);
});

test("changing the pinned version replaces only guardian's command and args", () => {
  const old = JSON.stringify(
    {
      mcpServers: {
        guardian: {
          command: "npx",
          args: ["-y", "guardian-agent-mcp@1.0.0", "serve"],
          autoApprove: ["payment_status"],
        },
        b: { command: "b" },
      },
    },
    null,
    2,
  );
  const fs = memoryFs({ "/home/ana/.cursor/mcp.json": old });
  const result = plan(fs, { harness: "cursor", scope: "personal" });
  const parsed = JSON.parse(result.after);
  assert.deepEqual(parsed.mcpServers.guardian.args, ENTRY.args);
  assert.deepEqual(parsed.mcpServers.guardian.autoApprove, ["payment_status"]);
  assert.deepEqual(parsed.mcpServers.b, { command: "b" });
});

test("legacy env block in an existing entry is dropped with a warning", () => {
  const legacy = JSON.stringify(
    {
      mcpServers: {
        guardian: {
          command: "npx",
          args: ["-y", "guardian-agent-mcp"],
          env: { GUARDIAN_CREDENTIAL: "gak_x" },
        },
      },
    },
    null,
    2,
  );
  const fs = memoryFs({ "/home/ana/.kiro/settings/mcp.json": legacy });
  const result = plan(fs, { harness: "kiro", scope: "personal" });
  assert.equal(JSON.parse(result.after).mcpServers.guardian.env, undefined);
  assert.ok(result.warnings.some((w) => /"env" block/.test(w)));
  assert.ok(!result.warnings.join("\n").includes("gak_x"));
});

test("removal removes only guardian", () => {
  const original =
    JSON.stringify(
      {
        keep: 1,
        mcpServers: {
          a: { command: "a" },
          guardian: ENTRY,
          z: { command: "z" },
        },
      },
      null,
      2,
    ) + "\n";
  const fs = memoryFs({ "/home/ana/.cursor/mcp.json": original });
  const result = planRemoval({
    harness: "cursor",
    scope: "personal",
    home: POSIX_HOME,
    cwd: POSIX_CWD,
    platform: "linux",
    readFile: fs.readFile,
    exists: fs.exists,
  });
  assert.equal(result.changed, true);
  assert.deepEqual(JSON.parse(result.after), {
    keep: 1,
    mcpServers: { a: { command: "a" }, z: { command: "z" } },
  });
  assert.match(result.diff, /^- +"guardian": \{/m);
});

test("removal when nothing to remove or no file is a no-op", () => {
  const fs = memoryFs({
    "/home/ana/.cursor/mcp.json": '{"mcpServers":{"a":{"command":"a"}}}',
  });
  const noEntry = planRemoval({
    harness: "cursor",
    scope: "personal",
    home: POSIX_HOME,
    platform: "linux",
    readFile: fs.readFile,
    exists: fs.exists,
  });
  assert.equal(noEntry.changed, false);
  const noFile = planRemoval({
    harness: "kiro",
    scope: "personal",
    home: POSIX_HOME,
    platform: "linux",
    readFile: fs.readFile,
    exists: fs.exists,
  });
  assert.equal(noFile.changed, false);
  assert.equal(noFile.existed, false);
});

test("invalid JSON is refused and the file is never overwritten", async () => {
  const bad = '{ "mcpServers": { "a": } ';
  const fs = memoryFs({ "/home/ana/.cursor/mcp.json": bad });
  assert.throws(
    () => plan(fs, { harness: "cursor", scope: "personal" }),
    (e) => e.code === "invalid_json" && /Nothing was changed/.test(e.message),
  );
  assert.throws(
    () =>
      planRemoval({
        harness: "cursor",
        scope: "personal",
        home: POSIX_HOME,
        platform: "linux",
        readFile: fs.readFile,
        exists: fs.exists,
      }),
    { code: "invalid_json" },
  );
  assert.equal(fs.files.get("/home/ana/.cursor/mcp.json"), bad);
  assert.equal(fs.calls.length, 0);
});

test("wrong-shaped JSON and duplicate guardian keys are refused", () => {
  assert.throws(
    () =>
      plan(memoryFs({ "/home/ana/.cursor/mcp.json": "[]" }), {
        harness: "cursor",
        scope: "personal",
      }),
    { code: "invalid_config" },
  );
  assert.throws(
    () =>
      plan(memoryFs({ "/home/ana/.cursor/mcp.json": '{"mcpServers": []}' }), {
        harness: "cursor",
        scope: "personal",
      }),
    { code: "invalid_config" },
  );
  const dup =
    '{"mcpServers": {"guardian": {"command": "a"}, "guardian": {"command": "b"}}}';
  assert.throws(
    () =>
      plan(memoryFs({ "/home/ana/.cursor/mcp.json": dup }), {
        harness: "cursor",
        scope: "personal",
      }),
    { code: "duplicate_entries" },
  );
});

test("applyPlan writes a .bak first, then an atomic temp+rename write", async () => {
  const original = '{\n  "mcpServers": {}\n}\n';
  const file = "/home/ana/.cursor/mcp.json";
  const fs = memoryFs({ [file]: original });
  const result = await applyPlan(
    plan(fs, { harness: "cursor", scope: "personal" }),
    fs.deps,
  );
  assert.equal(result.written, true);
  assert.equal(result.backupPath, `${file}.bak`);
  assert.equal(fs.files.get(`${file}.bak`), original);
  assert.deepEqual(
    JSON.parse(fs.files.get(file)).mcpServers.guardian,
    CURSOR_ENTRY,
  );
  const order = fs.calls.map(([name]) => name);
  assert.deepEqual(order, ["mkdir", "copyFile", "writeFile", "rename"]);
  assert.match(fs.calls[2][1], /\.mcp\.json\.guardian-.*\.tmp$/);
  assert.equal(fs.calls[3][2], file);
  assert.ok([...fs.files.keys()].every((k) => !k.endsWith(".tmp")));
});

test("a second change keeps the first backup", async () => {
  const file = "/home/ana/.cursor/mcp.json";
  const fs = memoryFs({ [file]: '{"mcpServers":{}}' });
  await applyPlan(plan(fs, { harness: "cursor", scope: "personal" }), fs.deps);
  const removal = planRemoval({
    harness: "cursor",
    scope: "personal",
    home: POSIX_HOME,
    platform: "linux",
    readFile: fs.readFile,
    exists: fs.exists,
  });
  const result = await applyPlan(removal, fs.deps);
  assert.equal(fs.files.get(`${file}.bak`), '{"mcpServers":{}}');
  assert.match(result.backupPath, /\.bak-20261221T100000Z$/);
});

test("creating a file makes parent directories and no backup", async () => {
  const fs = memoryFs();
  const result = await applyPlan(
    plan(fs, { harness: "kiro", scope: "project" }),
    fs.deps,
  );
  assert.equal(result.backupPath, null);
  assert.deepEqual(fs.calls[0], ["mkdir", "/work/repo/.kiro/settings"]);
  assert.ok(fs.files.has("/work/repo/.kiro/settings/mcp.json"));
});

test("applyPlan refuses when the file changed after the preview", async () => {
  const file = "/home/ana/.cursor/mcp.json";
  const fs = memoryFs({ [file]: '{"mcpServers":{}}' });
  const preview = plan(fs, { harness: "cursor", scope: "personal" });
  fs.files.set(file, '{"mcpServers":{"new":{"command":"n"}}}');
  await assert.rejects(applyPlan(preview, fs.deps), { code: "config_changed" });
  assert.equal(fs.files.get(file), '{"mcpServers":{"new":{"command":"n"}}}');
  assert.equal(
    fs.calls.filter(([n]) => n === "writeFile" || n === "rename").length,
    0,
  );
});

test("project scope warns that an untrusted repo can choose the signer and backend", () => {
  const project = plan(memoryFs(), { harness: "cursor", scope: "project" });
  assert.ok(project.warnings.some((w) => /signer and backend/.test(w)));
  const personal = plan(memoryFs(), { harness: "cursor", scope: "personal" });
  assert.equal(personal.warnings.length, 0);
  assert.ok(
    plan(memoryFs(), { harness: "codex", scope: "project" }).warnings.some(
      (w) => /trusted projects/.test(w),
    ),
  );
  assert.ok(
    plan(memoryFs(), {
      harness: "claude-code",
      scope: "project",
    }).warnings.some((w) => /approve/.test(w)),
  );
});

test("unpinned package spec warns", () => {
  const result = plan(memoryFs(), {
    harness: "cursor",
    scope: "personal",
    packageSpec: "guardian-agent-mcp",
  });
  assert.ok(result.warnings.some((w) => /not pinned/.test(w)));
});

test("default package spec is pinned to this package's version", () => {
  const { version } = JSON.parse(
    readFileSync(
      new URL("../packages/guardian-agent-mcp/package.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(DEFAULT_PACKAGE_SPEC, `guardian-agent-mcp@${version}`);
});

// ---- Codex TOML

const CODEX_FILE = "/home/ana/.codex/config.toml";

test("codex: creates config.toml with only the guardian table", () => {
  const result = plan(memoryFs(), { harness: "codex", scope: "personal" });
  assert.equal(
    result.after,
    `[mcp_servers.guardian]\ncommand = "npx"\nargs = ["-y", "${SPEC}", "serve"]\n`,
  );
});

test("codex: appends after existing content and keeps it byte for byte", () => {
  const original = `# my config\nmodel = "gpt-5"\n\n[mcp_servers.context7]\ncommand = "npx"\nargs = ["-y", "@upstash/context7-mcp"]\n\n[mcp_servers.context7.env]\nMY_ENV_VAR = "x"\n`;
  const fs = memoryFs({ [CODEX_FILE]: original });
  const result = plan(fs, { harness: "codex", scope: "personal" });
  assert.ok(result.after.startsWith(original.trimEnd()));
  assert.match(
    result.after,
    /\n\n\[mcp_servers\.guardian\]\ncommand = "npx"\nargs = \["-y", "guardian-agent-mcp@9\.9\.9", "serve"\]\n$/,
  );
  assert.ok(
    !result.diff
      .split("\n")
      .slice(2)
      .some((l) => l.startsWith("- ")),
    "no removed lines",
  );
});

test("codex: replaces an outdated guardian table in place, idempotent afterwards", async () => {
  const original = `a = 1\n\n[mcp_servers.guardian]\ncommand = "npx"\nargs = ["-y", "guardian-agent-mcp@1.0.0"]\n\n[other]\nb = 2\n`;
  const fs = memoryFs({ [CODEX_FILE]: original });
  const first = plan(fs, { harness: "codex", scope: "personal" });
  assert.equal(
    first.after,
    `a = 1\n\n[mcp_servers.guardian]\ncommand = "npx"\nargs = ["-y", "${SPEC}", "serve"]\n\n[other]\nb = 2\n`,
  );
  await applyPlan(first, fs.deps);
  assert.equal(
    plan(fs, { harness: "codex", scope: "personal" }).changed,
    false,
  );
});

test("codex: removal drops guardian and its sub-tables only", () => {
  const original = `a = 1\n\n[mcp_servers.guardian]\ncommand = "npx"\nargs = ["x"]\n\n[mcp_servers.guardian.env]\nK = "v"\n\n[mcp_servers.keep]\ncommand = "k"\n`;
  const fs = memoryFs({ [CODEX_FILE]: original });
  const result = planRemoval({
    harness: "codex",
    scope: "personal",
    home: POSIX_HOME,
    platform: "linux",
    readFile: fs.readFile,
    exists: fs.exists,
  });
  assert.equal(result.after, `a = 1\n\n[mcp_servers.keep]\ncommand = "k"\n`);
});

test("codex: CRLF files keep CRLF, quoted headers are recognised", () => {
  const original = `[mcp_servers."guardian"]\r\ncommand = "old"\r\n\r\n[x]\r\ny = 1\r\n`;
  const fs = memoryFs({ [CODEX_FILE]: original });
  const result = plan(fs, { harness: "codex", scope: "personal" });
  assert.ok(!/[^\r]\n/.test(result.after));
  assert.ok(result.after.includes(`command = "npx"`));
  assert.ok(!result.after.includes(`"old"`));
  assert.ok(result.after.includes("[x]\r\ny = 1"));
});

test("codex: duplicate tables, dotted or inline definitions are refused", () => {
  const dup = `[mcp_servers.guardian]\ncommand = "a"\n\n[mcp_servers.guardian]\ncommand = "b"\n`;
  assert.throws(
    () =>
      plan(memoryFs({ [CODEX_FILE]: dup }), {
        harness: "codex",
        scope: "personal",
      }),
    { code: "duplicate_entries" },
  );
  assert.throws(
    () =>
      plan(memoryFs({ [CODEX_FILE]: `mcp_servers.guardian.command = "a"\n` }), {
        harness: "codex",
        scope: "personal",
      }),
    { code: "unsupported_toml_layout" },
  );
  assert.throws(
    () =>
      plan(
        memoryFs({
          [CODEX_FILE]: `[mcp_servers]\nguardian = { command = "a" }\n`,
        }),
        { harness: "codex", scope: "personal" },
      ),
    { code: "unsupported_toml_layout" },
  );
  assert.throws(
    () =>
      plan(
        memoryFs({ [CODEX_FILE]: `mcp_servers = { a = { command = "a" } }\n` }),
        { harness: "codex", scope: "personal" },
      ),
    { code: "unsupported_toml_layout" },
  );
});

test("codex: a guardian-looking line inside a multi-line string is ignored", () => {
  const original = `note = """\n[mcp_servers.guardian]\n"""\n`;
  const result = plan(memoryFs({ [CODEX_FILE]: original }), {
    harness: "codex",
    scope: "personal",
  });
  assert.ok(result.after.startsWith(original));
  assert.equal(result.after.split("[mcp_servers.guardian]").length, 3);
});

// ---- Detection

test("detectHarnesses reports only harnesses with a marker, via injected exists", () => {
  const present = new Set([
    "/home/ana/.cursor",
    "/work/repo/.kiro",
    "/home/ana/.claude.json",
  ]);
  const found = detectHarnesses({
    home: "/home/ana",
    cwd: "/work/repo",
    platform: "linux",
    exists: (p) => present.has(p),
  });
  assert.deepEqual(
    found.map((f) => [f.id, f.scopes]),
    [
      ["claude-code", ["project"]],
      ["cursor", ["personal"]],
      ["kiro", ["project"]],
    ],
  );
  assert.deepEqual(
    detectHarnesses({
      home: "/h",
      cwd: "/c",
      platform: "linux",
      exists: () => false,
    }),
    [],
  );
});

test("detection on Windows uses Windows paths", () => {
  const present = new Set(["C:\\Users\\Ana\\.codex"]);
  const found = detectHarnesses({
    home: "C:\\Users\\Ana",
    cwd: "C:\\r",
    platform: "win32",
    exists: (p) => present.has(p),
  });
  assert.deepEqual(
    found.map((f) => f.id),
    ["codex"],
  );
});

// ---- Real temp directory (no access to the real home)

test("applyPlan on a real temp directory round-trips install and removal", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "guardian-installer-"));
  try {
    const home = path.join(root, "home");
    await mkdir(path.join(home, ".cursor"), { recursive: true });
    const file = path.join(home, ".cursor", "mcp.json");
    const original =
      '{\n  "mcpServers": {\n    "other": { "command": "o" }\n  }\n}\n';
    await writeFile(file, original);
    const options = {
      harness: "cursor",
      scope: "personal",
      home,
      cwd: root,
      packageSpec: SPEC,
    };
    const installed = planInstall(options);
    const result = await applyPlan(installed);
    assert.equal(result.written, true);
    assert.equal(await readFile(`${file}.bak`, "utf8"), original);
    const parsed = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(parsed.mcpServers.guardian, CURSOR_ENTRY);
    assert.deepEqual(parsed.mcpServers.other, { command: "o" });
    assert.equal(planInstall(options).changed, false);
    await applyPlan(planRemoval(options));
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
      mcpServers: { other: { command: "o" } },
    });
    assert.ok(
      (await readdir(path.dirname(file))).every(
        (name) => !name.endsWith(".tmp"),
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("no postinstall or other install-time script in package.json", () => {
  const pkg = JSON.parse(
    readFileSync(
      new URL("../packages/guardian-agent-mcp/package.json", import.meta.url),
      "utf8",
    ),
  );
  for (const name of [
    "preinstall",
    "install",
    "postinstall",
    "prepare",
    "prepublish",
  ]) {
    assert.equal(pkg.scripts?.[name], undefined, `${name} must not exist`);
  }
});

test("removal keeps the rest of the file byte for byte in every position", () => {
  const g = '"guardian": { "command": "npx", "args": ["-y", "x", "serve"] }';
  const layouts = [
    [
      `{\n  "mcpServers": {\n    ${g},\n    "a": { "command": "a" }\n  }\n}\n`,
      `{\n  "mcpServers": {\n    "a": { "command": "a" }\n  }\n}\n`,
    ],
    [
      `{\n  "mcpServers": {\n    "a": { "command": "a" },\n    ${g}\n  }\n}\n`,
      `{\n  "mcpServers": {\n    "a": { "command": "a" }\n  }\n}\n`,
    ],
    [
      `{"mcpServers":{"a":1,${g.replace(/ /g, "")}, "b":2}}`,
      `{"mcpServers":{"a":1,"b":2}}`,
    ],
    [`{\n  "mcpServers": {\n    ${g}\n  }\n}\n`, `{\n  "mcpServers": {}\n}\n`],
  ];
  for (const [before, after] of layouts) {
    const fs = memoryFs({ "/home/ana/.cursor/mcp.json": before });
    const result = planRemoval({
      harness: "cursor",
      scope: "personal",
      home: POSIX_HOME,
      platform: "linux",
      readFile: fs.readFile,
      exists: fs.exists,
    });
    assert.equal(result.after, after);
  }
});

test("only Cursor's entry carries type stdio; Kiro and Claude Code keep command and args", () => {
  const entryOf = (harness, scope, file) =>
    JSON.parse(plan(memoryFs(), { harness, scope }).after).mcpServers.guardian;
  assert.deepEqual(entryOf("cursor", "personal"), CURSOR_ENTRY);
  assert.deepEqual(entryOf("kiro", "personal"), ENTRY);
  assert.deepEqual(entryOf("claude-code", "project"), ENTRY);
});

test("an existing Cursor entry without type is updated to include it", () => {
  const file = "/home/ana/.cursor/mcp.json";
  const old = JSON.stringify(
    {
      mcpServers: { guardian: { command: "npx", args: ["-y", SPEC, "serve"] } },
    },
    null,
    2,
  );
  const result = plan(memoryFs({ [file]: old }), {
    harness: "cursor",
    scope: "personal",
  });
  assert.equal(result.changed, true);
  assert.deepEqual(JSON.parse(result.after).mcpServers.guardian, CURSOR_ENTRY);
});
