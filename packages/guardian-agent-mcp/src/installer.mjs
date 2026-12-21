// Installer for the Guardian MCP entry in coding-harness configuration files.
//
// Nothing here runs on package install. The CLI calls planInstall/planRemoval to
// preview a diff and calls applyPlan only after the user confirms.
//
// Every harness below lists the exact file and format that was checked against the
// vendor's own documentation on 2026-12-21. A harness or scope that could not be
// verified is NOT listed as installable; it is documented as manual-only.
//
// Sources
//   claude-code  https://code.claude.com/docs/en/mcp  ("MCP installation scopes")
//     - project scope: `.mcp.json` in the project root, top-level `mcpServers`
//       (the documented example shows exactly this shape; an entry without `type`
//       is read as a stdio server).
//     - user and local scopes live inside `~/.claude.json`. The docs name the file
//       but do not document the JSON layout for user scope, and Claude Code rewrites
//       that file as application state, so this installer does not edit it. Use the
//       documented command `claude mcp add --scope user guardian -- npx -y <spec> serve`.
//   cursor       https://cursor.com/docs/context/mcp (redirects to the page below)
//                https://docs.grok.com/build/agents-window/mcp ("Configuration locations")
//     - project: `.cursor/mcp.json`; global: `~/.cursor/mcp.json`; top-level `mcpServers`
//       with `command`, `args`, `env` for stdio servers. Cursor's own docs host
//       redirected to the page above when fetched; the page documents these paths.
//   kiro         https://kiro.dev/docs/mcp/configuration/
//     - workspace: `.kiro/settings/mcp.json`; user: `~/.kiro/settings/mcp.json`;
//       top-level `mcpServers`; workspace entries take precedence over user entries.
//   codex        https://developers.openai.com/codex/mcp
//                (redirects to https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
//     - user: `~/.codex/config.toml`; project: `.codex/config.toml` (trusted projects
//       only); one `[mcp_servers.<name>]` table per server with `command` and `args`.
//     - The CODEX_HOME override was not verified and is not honored here.
//
// Personal ("user") scope is the default recommendation: a project file can be edited
// by anyone who controls the repository.

import { readFileSync, existsSync } from "node:fs"
import * as fsp from "node:fs/promises"
import path from "node:path"

export const SERVER_NAME = "guardian"
export const PACKAGE_NAME = "guardian-agent-mcp"

function readPackageVersion() {
  const url = new URL("../package.json", import.meta.url)
  return JSON.parse(readFileSync(url, "utf8")).version
}

export const DEFAULT_PACKAGE_SPEC = `${PACKAGE_NAME}@${readPackageVersion()}`

export class InstallerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "InstallerError"
    this.code = code
  }
}

// `personal`/`project` hold path segments relative to the home directory / the project
// directory. A scope that is absent is not installable by this tool.
export const HARNESSES = Object.freeze([
  Object.freeze({
    id: "claude-code",
    name: "Claude Code",
    scopes: Object.freeze(["project"]),
    format: "json",
    project: Object.freeze([".mcp.json"]),
    detect: Object.freeze({ home: [".claude.json", ".claude"], project: [".mcp.json", ".claude"] }),
    manualPersonal: "claude mcp add --scope user guardian -- npx -y <package> serve",
  }),
  Object.freeze({
    id: "cursor",
    name: "Cursor",
    scopes: Object.freeze(["personal", "project"]),
    format: "json",
    personal: Object.freeze([".cursor", "mcp.json"]),
    project: Object.freeze([".cursor", "mcp.json"]),
    detect: Object.freeze({ home: [".cursor"], project: [".cursor"] }),
  }),
  Object.freeze({
    id: "kiro",
    name: "Kiro",
    scopes: Object.freeze(["personal", "project"]),
    format: "json",
    personal: Object.freeze([".kiro", "settings", "mcp.json"]),
    project: Object.freeze([".kiro", "settings", "mcp.json"]),
    detect: Object.freeze({ home: [".kiro"], project: [".kiro"] }),
  }),
  Object.freeze({
    id: "codex",
    name: "Codex",
    scopes: Object.freeze(["personal", "project"]),
    format: "toml",
    personal: Object.freeze([".codex", "config.toml"]),
    project: Object.freeze([".codex", "config.toml"]),
    detect: Object.freeze({ home: [".codex"], project: [".codex"] }),
  }),
])

const SPEC_PATTERN = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(@[A-Za-z0-9][A-Za-z0-9._-]*)?$/i

function pathFor(platform) {
  return platform === "win32" ? path.win32 : path.posix
}

function findHarness(id) {
  const harness = HARNESSES.find((h) => h.id === id)
  if (!harness) {
    throw new InstallerError("unknown_harness", `Unknown harness "${id}". Supported: ${HARNESSES.map((h) => h.id).join(", ")}.`)
  }
  return harness
}

function resolveTarget({ harness, scope, cwd, home, platform = process.platform, packageSpec }) {
  const h = findHarness(harness)
  if (scope !== "personal" && scope !== "project") {
    throw new InstallerError("unsupported_scope", `Scope must be "personal" or "project".`)
  }
  if (!h[scope]) {
    const hint = scope === "personal" && h.manualPersonal
      ? ` Run this yourself instead: ${h.manualPersonal.replace("<package>", packageSpec ?? DEFAULT_PACKAGE_SPEC)}`
      : ""
    throw new InstallerError("unsupported_scope", `${h.name} ${scope} scope is not supported by the installer.${hint}`)
  }
  const base = scope === "personal" ? home : cwd
  if (typeof base !== "string" || !base) {
    throw new InstallerError("invalid_arguments", `${scope === "personal" ? "home" : "cwd"} is required for ${scope} scope.`)
  }
  const p = pathFor(platform)
  return { h, file: p.join(base, ...h[scope]) }
}

function validateSpec(packageSpec) {
  if (typeof packageSpec !== "string" || !SPEC_PATTERN.test(packageSpec)) {
    throw new InstallerError("invalid_package_spec", `Invalid package spec "${String(packageSpec).slice(0, 80)}".`)
  }
}

// Cursor documents `type` as required for local command servers
// (https://docs.grok.com/build/agents-window/mcp, the page cursor.com/docs/context/mcp
// redirects to), so its entry carries `"type": "stdio"`. The other clients' documented
// entries are `command` and `args` only.
const TYPED_HARNESSES = new Set(["cursor"])

export function serverEntry(packageSpec, harnessId) {
  const entry = { command: "npx", args: ["-y", packageSpec, "serve"] }
  return TYPED_HARNESSES.has(harnessId) ? { type: "stdio", ...entry } : entry
}

// ---------------------------------------------------------------------------------
// Text helpers

function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n"
}

function detectIndent(text) {
  const match = /^([ \t]+)\S/m.exec(text)
  if (!match) return 2
  return match[1].startsWith("\t") ? "\t" : match[1].length
}

function splitBom(text) {
  return text.charCodeAt(0) === 0xfeff ? { bom: "\ufeff", body: text.slice(1) } : { bom: "", body: text }
}

// Minimal line diff (common prefix/suffix trimmed, LCS on the middle).
export function renderDiff(before, after, filePath) {
  const a = before === null || before === "" ? [] : before.split(/\r?\n/)
  const b = after === null || after === "" ? [] : after.split(/\r?\n/)
  if (a.at(-1) === "") a.pop()
  if (b.at(-1) === "") b.pop()
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const n = midA.length
  const m = midB.length
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  const ops = []
  for (let k = 0; k < start; k += 1) ops.push([" ", a[k]])
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) {
      ops.push([" ", midA[i]])
      i += 1
      j += 1
    } else if (j < m && (i === n || table[i][j + 1] >= table[i + 1][j])) {
      ops.push(["+", midB[j]])
      j += 1
    } else {
      ops.push(["-", midA[i]])
      i += 1
    }
  }
  for (let k = endA; k < a.length; k += 1) ops.push([" ", a[k]])

  if (!ops.some(([kind]) => kind !== " ")) return ""
  const context = 2
  const keep = new Array(ops.length).fill(false)
  ops.forEach(([kind], index) => {
    if (kind === " ") return
    for (let k = Math.max(0, index - context); k <= Math.min(ops.length - 1, index + context); k += 1) keep[k] = true
  })
  const lines = [`--- ${before === null ? "/dev/null" : filePath}`, `+++ ${filePath}`]
  let gap = false
  ops.forEach(([kind, text], index) => {
    if (!keep[index]) {
      gap = true
      return
    }
    if (gap && lines.length > 2) lines.push("...")
    gap = false
    lines.push(`${kind} ${text}`)
  })
  return lines.join("\n")
}

// ---------------------------------------------------------------------------------
// JSON harnesses
//
// Edits are made at text level so everything outside Guardian's entry stays byte for
// byte the same (key order, indentation, inline objects, line endings, BOM).

// Position-aware parse of valid JSON. Objects carry their members' spans.
function scanJson(text) {
  let pos = 0
  const skipWs = () => {
    while (pos < text.length && " \t\r\n".includes(text[pos])) pos += 1
  }
  const readString = () => {
    const begin = pos
    pos += 1
    while (text[pos] !== '"') pos += text[pos] === "\\" ? 2 : 1
    pos += 1
    return JSON.parse(text.slice(begin, pos))
  }
  const readValue = () => {
    skipWs()
    const start = pos
    const ch = text[pos]
    if (ch === "{") {
      pos += 1
      const members = []
      skipWs()
      if (text[pos] === "}") {
        pos += 1
        return { type: "object", start, end: pos, members }
      }
      for (;;) {
        skipWs()
        const keyStart = pos
        const key = readString()
        skipWs()
        pos += 1 // :
        const value = readValue()
        members.push({ key, keyStart, value })
        skipWs()
        if (text[pos] === ",") {
          pos += 1
          continue
        }
        pos += 1 // }
        return { type: "object", start, end: pos, members }
      }
    }
    if (ch === "[") {
      pos += 1
      skipWs()
      if (text[pos] === "]") {
        pos += 1
        return { type: "array", start, end: pos }
      }
      for (;;) {
        readValue()
        skipWs()
        if (text[pos] === ",") {
          pos += 1
          continue
        }
        pos += 1 // ]
        return { type: "array", start, end: pos }
      }
    }
    if (ch === '"') {
      readString()
      return { type: "string", start, end: pos }
    }
    while (pos < text.length && !",}] \t\r\n".includes(text[pos])) pos += 1
    return { type: "scalar", start, end: pos }
  }
  const root = readValue()
  return root
}

function parseJsonConfig(raw, file) {
  const { bom, body } = splitBom(raw)
  if (body.trim() === "") return { bom, body, empty: true, root: null, servers: null }
  let doc
  try {
    doc = JSON.parse(body)
  } catch (error) {
    throw new InstallerError(
      "invalid_json",
      `${file} is not valid JSON (${error.message}). Nothing was changed. Fix or remove the file, then try again.`,
    )
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new InstallerError("invalid_config", `${file} must contain a JSON object at the top level. Nothing was changed.`)
  }
  if (doc.mcpServers !== undefined && (doc.mcpServers === null || typeof doc.mcpServers !== "object" || Array.isArray(doc.mcpServers))) {
    throw new InstallerError("invalid_config", `${file}: "mcpServers" must be an object. Nothing was changed.`)
  }
  const root = scanJson(body)
  const rootDup = root.members.filter((m) => m.key === "mcpServers")
  if (rootDup.length > 1) {
    throw new InstallerError("duplicate_entries", `${file} defines "mcpServers" more than once. Remove the duplicate by hand first.`)
  }
  const servers = rootDup[0]?.value ?? null
  if (servers && servers.members.filter((m) => m.key === SERVER_NAME).length > 1) {
    throw new InstallerError("duplicate_entries", `${file} defines "${SERVER_NAME}" more than once under mcpServers. Remove the duplicate by hand first.`)
  }
  return { bom, body, empty: false, root, servers, doc }
}

function indentUnit(body) {
  const detected = detectIndent(body)
  return detected === "\t" ? "\t" : " ".repeat(detected)
}

function lineIndent(body, index) {
  const lineStart = body.lastIndexOf("\n", index - 1) + 1
  return /^[ \t]*/.exec(body.slice(lineStart, index))[0]
}

function serializeValue(value, unit, prefix, eol) {
  return JSON.stringify(value, null, unit).replace(/\n/g, `${eol}${prefix}`)
}

// Inserts `"key": value` as the last member of an object node.
function insertMember(body, object, key, value, unit, eol) {
  const label = JSON.stringify(key)
  if (object.members.length === 0) {
    const closing = lineIndent(body, object.start)
    const inner = closing + unit
    const text = `{${eol}${inner}${label}: ${serializeValue(value, unit, inner, eol)}${eol}${closing}}`
    return body.slice(0, object.start) + text + body.slice(object.end)
  }
  const first = object.members[0]
  const last = object.members.at(-1)
  const multiline = body.slice(object.start, first.keyStart).includes("\n")
  const indent = multiline ? lineIndent(body, first.keyStart) : ""
  const sep = multiline ? `,${eol}${indent}` : ", "
  const text = `${sep}${label}: ${multiline ? serializeValue(value, unit, indent, eol) : JSON.stringify(value)}`
  return body.slice(0, last.value.end) + text + body.slice(last.value.end)
}

function removeMember(body, object, index) {
  const members = object.members
  if (members.length === 1) return body.slice(0, object.start + 1) + body.slice(object.end - 1)
  if (index === members.length - 1) return body.slice(0, members[index - 1].value.end) + body.slice(members[index].value.end)
  return body.slice(0, members[index].keyStart) + body.slice(members[index + 1].keyStart)
}

function sameEntry(entry, wanted) {
  return (
    entry !== null &&
    typeof entry === "object" &&
    entry.type === wanted.type &&
    entry.command === wanted.command &&
    Array.isArray(entry.args) &&
    entry.args.length === wanted.args.length &&
    entry.args.every((v, i) => v === wanted.args[i]) &&
    entry.env === undefined
  )
}

function jsonInstall(raw, file, packageSpec, warnings, harnessId) {
  const wanted = serverEntry(packageSpec, harnessId)
  const parsed = parseJsonConfig(raw ?? "", file)
  if (parsed.empty) {
    const eol = raw && raw.includes("\r\n") ? "\r\n" : "\n"
    return `${parsed.bom}${JSON.stringify({ mcpServers: { [SERVER_NAME]: wanted } }, null, 2).replace(/\n/g, eol)}${eol}`
  }
  const { bom, body, root, servers, doc } = parsed
  const eol = detectEol(body)
  const unit = indentUnit(body)
  let next
  if (!servers) {
    next = insertMember(body, root, "mcpServers", { [SERVER_NAME]: wanted }, unit, eol)
  } else {
    const index = servers.members.findIndex((m) => m.key === SERVER_NAME)
    if (index === -1) {
      next = insertMember(body, servers, SERVER_NAME, wanted, unit, eol)
    } else {
      const existing = doc.mcpServers[SERVER_NAME]
      if (sameEntry(existing, wanted)) return raw
      let replacement
      if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
        warnings.push(`The existing "${SERVER_NAME}" entry is not an object and will be replaced.`)
        replacement = wanted
      } else {
        if (existing.env !== undefined) {
          warnings.push(
            `The existing "${SERVER_NAME}" entry has an "env" block. It will be removed: the new entry starts signed out and you connect with "login". Keep the old entry if you still rely on legacy environment variables.`,
          )
        }
        delete existing.env
        if (wanted.type !== undefined) existing.type = wanted.type
        existing.command = wanted.command
        existing.args = wanted.args
        replacement = existing
      }
      const member = servers.members[index]
      const prefix = lineIndent(body, member.keyStart)
      const multiline = body.slice(servers.start, servers.members[0].keyStart).includes("\n")
      const text = multiline ? serializeValue(replacement, unit, prefix, eol) : JSON.stringify(replacement)
      next = body.slice(0, member.value.start) + text + body.slice(member.value.end)
    }
  }
  return `${bom}${next}`
}

function jsonRemove(raw, file) {
  if (raw === null) return raw
  const parsed = parseJsonConfig(raw, file)
  if (parsed.empty || !parsed.servers) return raw
  const index = parsed.servers.members.findIndex((m) => m.key === SERVER_NAME)
  if (index === -1) return raw
  return `${parsed.bom}${removeMember(parsed.body, parsed.servers, index)}`
}

// ---------------------------------------------------------------------------------
// Codex TOML (text-level merge of the [mcp_servers.guardian] table only)

const HEADER = /^\s*\[(?!\[)\s*([^\]]+?)\s*\]\s*(#.*)?$/
const ARRAY_HEADER = /^\s*\[\[/

function normalizeTablePath(raw) {
  return raw
    .split(".")
    .map((part) => part.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"))
    .join(".")
}

// Returns line records: { text, header: normalized table path | null, inString }
function scanToml(lines) {
  let inMulti = null
  let table = ""
  return lines.map((text) => {
    const startedInString = inMulti !== null
    let header = null
    if (!startedInString) {
      const match = HEADER.exec(text)
      if (match) {
        header = normalizeTablePath(match[1])
        table = header
      } else if (ARRAY_HEADER.test(text)) {
        header = normalizeTablePath(text.replace(/[\[\]\s]/g, ""))
        table = header
      }
    }
    for (const quote of ['"""', "'''"]) {
      const count = text.split(quote).length - 1
      if (count % 2 === 1) inMulti = inMulti === quote ? null : inMulti ?? quote
    }
    return { text, header, table, startedInString }
  })
}

function tomlBlock(packageSpec, eol) {
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${JSON.stringify("npx")}`,
    `args = [${["-y", packageSpec, "serve"].map((v) => JSON.stringify(v)).join(", ")}]`,
  ].join(eol)
}

function locateGuardianTables(records, file) {
  const main = `mcp_servers.${SERVER_NAME}`
  const ranges = []
  for (let i = 0; i < records.length; i += 1) {
    const { text, header, table, startedInString } = records[i]
    if (startedInString) continue
    if (header === main || (header && header.startsWith(`${main}.`))) {
      let end = i + 1
      while (end < records.length && records[end].header === null) end += 1
      ranges.push({ start: i, end, main: header === main })
      i = end - 1
      continue
    }
    if (header === null) {
      if (/^\s*mcp_servers\s*=/.test(text) || /^\s*mcp_servers\s*\.\s*["']?guardian["']?\s*[.=]/.test(text)) {
        throw new InstallerError("unsupported_toml_layout", `${file} defines mcp_servers with inline or dotted keys. Edit it by hand; nothing was changed.`)
      }
      if (table === "mcp_servers" && /^\s*["']?guardian["']?\s*[.=]/.test(text)) {
        throw new InstallerError("unsupported_toml_layout", `${file} defines "guardian" inline under [mcp_servers]. Edit it by hand; nothing was changed.`)
      }
    }
  }
  if (ranges.filter((r) => r.main).length > 1) {
    throw new InstallerError("duplicate_entries", `${file} defines [mcp_servers.${SERVER_NAME}] more than once. Remove the duplicate by hand first.`)
  }
  return ranges
}

function tomlInstall(raw, file, packageSpec) {
  const eol = raw ? detectEol(raw) : "\n"
  const block = tomlBlock(packageSpec, eol)
  if (raw === null || raw.trim() === "") return `${block}${eol}`
  const lines = raw.split(/\r?\n/)
  const ranges = locateGuardianTables(scanToml(lines), file)
  const main = ranges.find((r) => r.main)
  if (!main) {
    const body = raw.replace(/(\r?\n)*$/, "")
    return `${body}${eol}${eol}${block}${eol}`
  }
  const current = lines.slice(main.start, main.end)
  while (current.length && current.at(-1).trim() === "") current.pop()
  if (current.join("\n") === block.split(eol).join("\n")) return raw
  const blank = lines.slice(main.start + current.length, main.end)
  lines.splice(main.start, main.end - main.start, ...block.split(eol), ...blank)
  return lines.join(eol)
}

function tomlRemove(raw, file) {
  if (raw === null) return raw
  const lines = raw.split(/\r?\n/)
  const ranges = locateGuardianTables(scanToml(lines), file)
  if (!ranges.length) return raw
  for (let k = ranges.length - 1; k >= 0; k -= 1) {
    const range = ranges[k]
    let start = range.start
    const floor = k > 0 ? ranges[k - 1].end : 0
    // A table that ends the file takes one separating blank line with it.
    if (range.end >= lines.length && start - 1 >= floor && lines[start - 1].trim() === "") start -= 1
    lines.splice(start, range.end - start)
  }
  const eol = detectEol(raw)
  return lines.join(eol)
}

// ---------------------------------------------------------------------------------
// Public API

function buildPlan({ harness, scope, file, existed, before, after, warnings, h }) {
  const changed = after !== before && !(before === null && after === null)
  return {
    harness,
    harnessName: h.name,
    scope,
    path: file,
    existed,
    before,
    after,
    changed,
    diff: changed ? renderDiff(before, after, file) : "",
    warnings,
  }
}

function scopeWarnings(h, scope) {
  const warnings = []
  if (scope === "project") {
    warnings.push(
      "Project scope writes into the repository. Anyone who can change this file can choose which package, signer and backend your agent runs. Prefer personal scope unless this repository is fully trusted.",
    )
    if (h.id === "codex") warnings.push("Codex only reads project .codex/config.toml for trusted projects.")
    if (h.id === "claude-code") warnings.push("Claude Code asks you to approve project-scoped servers from .mcp.json before using them.")
  }
  return warnings
}

function loadCurrent(file, readFile, exists) {
  if (!exists(file)) return { existed: false, before: null }
  return { existed: true, before: readFile(file, "utf8") }
}

export function planInstall({
  harness,
  scope = "personal",
  cwd = process.cwd(),
  home,
  platform = process.platform,
  packageSpec = DEFAULT_PACKAGE_SPEC,
  readFile = (file, enc) => readFileSync(file, enc),
  exists = existsSync,
} = {}) {
  validateSpec(packageSpec)
  const { h, file } = resolveTarget({ harness, scope, cwd, home, platform, packageSpec })
  const { existed, before } = loadCurrent(file, readFile, exists)
  const warnings = scopeWarnings(h, scope)
  if (!packageSpec.slice(1).includes("@")) {
    warnings.push(`"${packageSpec}" is not pinned to a version. Pin the tested release, for example ${PACKAGE_NAME}@<version>.`)
  }
  const after = h.format === "toml"
    ? tomlInstall(before, file, packageSpec)
    : jsonInstall(before, file, packageSpec, warnings, harness)
  return buildPlan({ harness, scope, file, existed, before, after, warnings, h })
}

export function planRemoval({
  harness,
  scope = "personal",
  cwd = process.cwd(),
  home,
  platform = process.platform,
  readFile = (file, enc) => readFileSync(file, enc),
  exists = existsSync,
} = {}) {
  const { h, file } = resolveTarget({ harness, scope, cwd, home, platform })
  const { existed, before } = loadCurrent(file, readFile, exists)
  const warnings = scopeWarnings(h, scope)
  const after = h.format === "toml" ? tomlRemove(before, file) : jsonRemove(before, file)
  return buildPlan({ harness, scope, file, existed, before, after, warnings, h })
}

function backupName(file, stamp, taken) {
  return taken(`${file}.bak`) ? `${file}.bak-${stamp}` : `${file}.bak`
}

// Writes a plan. Refuses if the file changed since the plan was made, copies the current
// file to <file>.bak first (<file>.bak-<timestamp> when a .bak already exists), then writes
// a temp file in the same directory and renames it over the target (atomic on one volume).
export async function applyPlan(plan, deps = {}) {
  const {
    writeFile = fsp.writeFile,
    mkdir = fsp.mkdir,
    copyFile = fsp.copyFile,
    rename = fsp.rename,
    unlink = fsp.unlink,
    readFile = fsp.readFile,
    stat = fsp.stat,
    realpath = fsp.realpath,
    exists = existsSync,
    now = Date.now,
  } = deps
  if (!plan || typeof plan.path !== "string" || typeof plan.after !== "string" && plan.changed) {
    throw new InstallerError("invalid_plan", "applyPlan needs a plan from planInstall or planRemoval.")
  }
  if (!plan.changed) return { path: plan.path, written: false, backupPath: null }

  const p = path.win32.isAbsolute(plan.path) && !path.posix.isAbsolute(plan.path) ? path.win32 : path.posix
  let target = plan.path
  let mode = 0o600
  if (plan.existed) {
    target = await Promise.resolve(realpath(plan.path)).catch(() => plan.path)
    const current = await readFile(target, "utf8")
    if (current !== plan.before) {
      throw new InstallerError("config_changed", `${plan.path} changed after the preview. Nothing was written; run the command again.`)
    }
    const info = await Promise.resolve(stat(target)).catch(() => null)
    if (info && typeof info.mode === "number") mode = info.mode & 0o777
  } else if (exists(plan.path)) {
    throw new InstallerError("config_changed", `${plan.path} appeared after the preview. Nothing was written; run the command again.`)
  }

  const dir = p.dirname(target)
  await mkdir(dir, { recursive: true })
  let backupPath = null
  if (plan.existed) {
    const stamp = new Date(now()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
    backupPath = backupName(target, stamp, exists)
    await copyFile(target, backupPath)
  }
  const temp = p.join(dir, `.${p.basename(target)}.guardian-${process.pid}-${now()}.tmp`)
  try {
    await writeFile(temp, plan.after, { encoding: "utf8", mode, flag: "wx" })
    await rename(temp, target)
  } catch (error) {
    await Promise.resolve(unlink(temp)).catch(() => {})
    throw error
  }
  return { path: target, written: true, backupPath }
}

export function detectHarnesses({
  cwd = process.cwd(),
  home,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  const p = pathFor(platform)
  const found = []
  for (const h of HARNESSES) {
    const scopes = []
    const homeHit = home && h.detect.home.some((name) => exists(p.join(home, name)))
    const projectHit = cwd && h.detect.project.some((name) => exists(p.join(cwd, name)))
    for (const scope of h.scopes) {
      if (scope === "personal" && homeHit) scopes.push("personal")
      if (scope === "project" && (projectHit || (h.id === "claude-code" && homeHit))) scopes.push("project")
    }
    if (scopes.length) found.push({ id: h.id, name: h.name, scopes })
  }
  return found
}
