import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { writeGateRun } from "../web/scripts/lib/evidence.mjs";

test("gate evidence redacts secrets and preserves prior runs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "guardian-evidence-"));
  try {
    const run = {
      id: "ID-02",
      status: "FAIL",
      profile: "live-me",
      owner: "identity lead",
      operator: "operator",
      revision: "abc123",
      startedAtUtc: "2026-12-02T00:00:00Z",
      command: "gate1 ID-02 --token secret-cli-value",
      exitCode: 1,
      expected: "association found",
      observed: "association missing",
      environment: "live-me",
      chain: {
        endpoint: "https://user:pass@example.com/rpc?key=secret-query",
        privateKey: "secret-key-value",
        signature: "secret-signature-value",
        amount: 123n,
      },
    };
    const first = await writeGateRun(directory, run);
    const second = await writeGateRun(directory, run);
    assert.notEqual(first.artifactRefs[0], second.artifactRefs[0]);
    const status = await readFile(join(directory, "status.json"), "utf8");
    const history = await readFile(
      join(directory, first.artifactRefs[0]),
      "utf8",
    );
    for (const secret of [
      "secret-cli-value",
      "secret-query",
      "secret-key-value",
      "secret-signature-value",
      "user:pass",
    ]) {
      assert.equal(status.includes(secret), false);
      assert.equal(history.includes(secret), false);
    }
    assert.equal(JSON.parse(status)["ID-02"].chain.amount, "123");
    assert.equal(JSON.parse(status)["ASSET-01"].status, "NOT RUN");
    await assert.rejects(writeGateRun(directory, { ...run, id: "ID-99" }));
    const blockedPath = join(directory, "not-a-directory");
    await writeFile(blockedPath, "file");
    await assert.rejects(writeGateRun(blockedPath, run));
  } finally {
    assert.equal(resolve(dirname(directory)), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  }
});
