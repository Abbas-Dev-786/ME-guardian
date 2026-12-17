import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const forbiddenDirectory =
  /^(?:\.guardian|\.git|\.next|\.open-next|\.wrangler|node_modules|coverage)$/i;
const forbiddenFile =
  /^(?:\.env(?:\..*)?|\.dev\.vars(?:\..*)?|.*\.(?:sqlite|sqlite3|db)(?:-wal|-shm|-journal)?|.*\.(?:pem|key|p12|pfx))$/i;

export function allowedSource(file) {
  const parts = file.replaceAll("\\", "/").split("/");
  if (
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        forbiddenDirectory.test(part) ||
        forbiddenFile.test(part),
    )
  )
    return false;
  return (
    parts[0] === "web" ||
    parts[0] === "vendor" ||
    // The agent client package is an npm workspace, so the stage's install needs it.
    (parts[0] === "packages" && parts[1] === "guardian-agent-mcp") ||
    [
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "scripts/next-with-root-env.mjs",
    ].includes(parts.join("/"))
  );
}

export function cleanBuildEnvironment(source) {
  const result = {};
  const allowed = new Set([
    "path",
    "systemroot",
    "windir",
    "comspec",
    "pathext",
    "temp",
    "tmp",
    "userprofile",
    "home",
  ]);
  for (const [name, value] of Object.entries(source))
    if (allowed.has(name.toLowerCase())) result[name] = value;
  return {
    ...result,
    CI: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
  };
}

export function assertEmptyCompiledEnvironment(content) {
  if (
    !/^\s*export const production = \{\};\s*export const development = \{\};\s*export const test = \{\};\s*$/.test(
      content,
    )
  )
    throw new Error(
      "Unsafe generated environment module: refusing to mark this build as deployable",
    );
}

function copySource(root, stage, file) {
  const pieces = file.split("/");
  let source = root;
  for (const piece of pieces) {
    source = join(source, piece);
    if (lstatSync(source).isSymbolicLink())
      throw new Error(`Source symlinks are not permitted: ${file}`);
  }
  if (!lstatSync(source).isFile()) return;
  const target = resolve(stage, ...pieces);
  if (!target.startsWith(stage + sep)) throw new Error("Invalid staging path");
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

function main() {
  if (process.argv.length !== 2)
    throw new Error("Usage: node scripts/cloudflare-stage.mjs");
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: repository, encoding: "utf8" },
  )
    .split("\0")
    .filter(allowedSource);
  const stage = mkdtempSync(join(tmpdir(), "guardian-cloudflare-stage-"));
  for (const file of new Set(files)) copySource(repository, stage, file);
  process.stdout.write(
    `Installing dependencies into isolated Cloudflare stage: ${stage}\n`,
  );
  const npm = join(
    dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  const install = spawnSync(
    process.execPath,
    [npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: stage, env: cleanBuildEnvironment(process.env), stdio: "inherit" },
  );
  if (install.error) throw install.error;
  if (install.status !== 0)
    throw new Error(
      `Staged dependency installation failed (${install.status ?? install.signal})`,
    );
  process.stdout.write(`Building isolated Cloudflare stage: ${stage}\n`);
  const result = spawnSync(
    process.execPath,
    [
      join(
        stage,
        "node_modules",
        "@opennextjs",
        "cloudflare",
        "dist",
        "cli",
        "index.js",
      ),
      "build",
    ],
    {
      cwd: join(stage, "web"),
      env: cleanBuildEnvironment(process.env),
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `Cloudflare build failed (${result.status ?? result.signal})`,
    );
  assertEmptyCompiledEnvironment(
    readFileSync(
      join(stage, "web", ".open-next", "cloudflare", "next-env.mjs"),
      "utf8",
    ),
  );
  process.stdout.write(
    `Environment check passed. Build output: ${join(stage, "web", ".open-next")}\n`,
  );
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
