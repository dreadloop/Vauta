import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("an unmatched desktop journey filter fails instead of passing zero journeys", () => {
  const result = spawnSync(process.execPath, ["e2e/run.js"], {
    cwd: new URL("..", import.meta.url), encoding: "utf8",
    env: { ...process.env, VAUTA_E2E_FILTER: "no-such-journey-939292" },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No E2E journeys matched/);
});

test("a missing desktop binary reports its spawn failure and removes its fixture", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "vauta-runner-test-"));
  try {
    // The runner resolves its binary from cwd; this empty directory has none.
    const runnerPath = fileURLToPath(new URL("../e2e/run.js", import.meta.url));
    const result = spawnSync(process.execPath, [runnerPath], {
      cwd: directory, encoding: "utf8", timeout: 5_000,
      env: { ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory,
        VAUTA_E2E_FILTER: "[MP3]" },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /ENOENT/);
    assert.doesNotMatch(result.stderr, /did not become ready|Unhandled 'error' event/);
    assert.deepEqual(readdirSync(directory), [], "failed launch must clean its isolated audio fixture");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
