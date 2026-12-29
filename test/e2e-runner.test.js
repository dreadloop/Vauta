import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { EventEmitter } from "node:events";
import vm from "node:vm";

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
    const [, failures] = result.stderr.match(/^(\d+) E2E journeys failed:$/m);
    assert(Number(failures) > 1, "a failure must not stop the journeys after it");
    assert.doesNotMatch(result.stderr, /did not become ready|Unhandled 'error' event/);
    assert.deepEqual(readdirSync(directory), [], "failed launch must clean its isolated audio fixture");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("journey restart returns live handles and cleans fixture screenshots", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "vauta-runner-restart-test-"));
  const runner = readFileSync(new URL("../e2e/run.js", import.meta.url), "utf8");
  const zoom = readFileSync(new URL("../e2e/zoom.e2e.js", import.meta.url), "utf8");
  const apps = [], browsers = [];
  let cleaned = false;
  const context = {
    assert, path, process, performance, Buffer,
    mkdirSync, writeFileSync,
    console: {log() {}, error() {}}, journeyFilter: null, completedJourneys: 0, appBinaryPath: "test-binary",
    createFixture: () => ({directory, fixturePaths: []}),
    availablePort: async () => 1234, waitForDriver: async () => {},
    spawn: () => {
      const app = Object.assign(new EventEmitter(), {exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter()});
      apps.push(app); return app;
    },
    stopApp: async app => { app.exitCode = 0; },
    removeFixtureDirectory: fixtureDirectory => { rmSync(fixtureDirectory, {recursive:true}); cleaned = true; },
    WebDriverClient: {connect: async () => {
      let activated = false;
      const browser = {activateWindow: async () => { activated = true; },
        waitForStartup: async () => { assert(activated, "native activation must precede startup rendering checks"); },
        executeSync: async () => null, deleteSession: async () => {},
        installInteractionDiagnostics: async () => {},
        sessionPath: suffix => suffix, request: async () => Buffer.from("test screenshot").toString("base64")};
      browsers.push(browser); return browser;
    }},
  };
  vm.createContext(context);
  vm.runInContext(runner.slice(runner.indexOf("async function runJourney("), runner.indexOf("async function runStartupRecovery(")), context);
  vm.runInContext(zoom.slice(zoom.indexOf("async function screenshot("), zoom.indexOf("export async function runZoom(")), context);
  try {
    await context.runJourney("restart test", async (browser, fixture, journey) => {
      const previousApp = journey.app;
      assert.equal(journey.browser, browser);
      const restarted = await journey.restart();
      assert.equal(previousApp.exitCode, 0);
      assert.notEqual(journey.app, previousApp);
      assert.equal(restarted.app, journey.app);
      assert.equal(restarted.browser, journey.browser);
      assert.equal(journey.app.exitCode, null);
      const screenshots = path.join(fixture.directory, "zoom-qa");
      await context.screenshot(restarted.browser, screenshots, "sample");
      assert.deepEqual(readdirSync(screenshots), ["sample.png"]);
    }, {});
    assert.equal(apps.length, 2); assert.equal(browsers.length, 2);
    assert(apps.every(app => app.exitCode === 0));
    assert(cleaned);
    assert.throws(() => readdirSync(directory), {code: "ENOENT"});
  } finally { rmSync(directory, {recursive:true, force:true}); }
});

test("failed journeys report their original failure and interaction state, clean up, and let the suite continue", async () => {
  const runner = readFileSync(new URL("../e2e/run.js", import.meta.url), "utf8");
  for (const unavailable of [false, true]) {
    const errors = [];
    let installed = 0, collected = 0, cleaned = 0, stopped = 0, deleted = 0;
    const browser = {waitForStartup: async () => {}, activateWindow: async () => {}, executeSync: async () => null,
      installInteractionDiagnostics: async () => { installed++; },
      interactionDiagnostics: async () => {
        collected++;
        if (unavailable) throw new Error("driver unavailable");
        return {focused: false, editor: {value: "Golden title"}};
      },
      deleteSession: async () => { deleted++; },
    };
    const context = { assert, path, process, performance, journeyFilter: null, completedJourneys: 0, failedJourneys: [],
      appBinaryPath: "test-binary", console: {log() {}, error: value => errors.push(value)},
      createFixture: () => ({directory: "isolated-fixture", fixturePaths: []}),
      availablePort: async () => 1234, waitForDriver: async () => {},
      spawn: () => Object.assign(new EventEmitter(), {
        exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
      }),
      stopApp: async () => { stopped++; },
      removeFixtureDirectory: () => { cleaned++; }, WebDriverClient: {connect: async () => browser},
    };
    vm.createContext(context);
    vm.runInContext(runner.slice(runner.indexOf("async function runJourney("), runner.indexOf("async function runStartupRecovery(")), context);
    const original = new Error("title did not commit");
    await context.runJourney("failed edit", async () => { throw original; });
    assert.deepEqual([...context.failedJourneys], ["failed edit"]);
    assert.equal(context.completedJourneys, 0);
    assert.equal(installed, 1); assert.equal(collected, 1);
    assert.equal(cleaned, 1); assert.equal(stopped, 1); assert.equal(deleted, 1);
    assert.equal(errors[1], unavailable ? "E2E interaction diagnostics unavailable."
      : 'E2E interaction diagnostics: {"focused":false,"editor":{"value":"Golden title"}}');
    assert.equal(errors[2], original);
    context.stopApp = async () => { throw new Error("still running"); };
    await assert.rejects(context.runJourney("stuck app", async () => {}), /Could not clean up after: stuck app/,
      "an app that may still be running must stop the suite");
  }
});
