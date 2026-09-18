import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("an unmatched desktop journey filter fails instead of passing zero journeys", () => {
  const result = spawnSync(process.execPath, ["e2e/run.js"], {
    cwd: new URL("..", import.meta.url), encoding: "utf8",
    env: { ...process.env, VAUTA_E2E_FILTER: "no-such-journey-939292" },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No E2E journeys matched/);
});
