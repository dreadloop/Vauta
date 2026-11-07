import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("both hosted workflows retain the full desktop suite and scope display changes to disposable runners", async () => {
  const wrapper = await readFile(new URL("../scripts/run-hosted-desktop.swift", import.meta.url), "utf8");
  for (const name of ["check", "release"]) {
    const workflow = await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
    assert.match(workflow, /run: swift scripts\/run-hosted-desktop\.swift/);
    assert.doesNotMatch(workflow, /VAUTA_E2E_FILTER/);
  }
  const displayChange = wrapper.indexOf("CGDisplaySetDisplayMode(display, mode, nil)");
  const guards = wrapper.slice(0, displayChange);
  assert(displayChange > 0);
  assert.match(guards, /guard environment\["GITHUB_ACTIONS"\] == "true",\s*environment\["RUNNER_ENVIRONMENT"\] == "github-hosted" else \{\s*fail\(/);
  assert.match(guards, /guard environment\["VAUTA_E2E_FILTER", default: ""\]\.isEmpty else \{\s*fail\(/);
  assert.match(wrapper, /suite\.arguments = \["npm", "run", "test:e2e:full"\]/);
  assert.match(wrapper, /suite\.waitUntilExit\(\)\s*exit\(suite\.terminationReason == \.exit \? suite\.terminationStatus : 1\)/);
});
