import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { stopApp } from "../e2e/app-process.js";

test("cleanup handles a failed spawn without waiting for an exit event", async () => {
  const app = spawn("/no-such-vauta-e2e-binary-923772");
  await once(app, "error");
  await stopApp(app);
  assert.equal(app.pid, undefined);
});

test("cleanup awaits process exit and tolerates a repeated cleanup", async () => {
  const app = spawn(process.execPath, ["-e", 'setInterval(() => {}, 1000); process.stdout.write("ready");']);
  try {
    await once(app.stdout, "data");
    await stopApp(app);
    assert.equal(app.signalCode, "SIGTERM");
    await stopApp(app);
  } finally {
    await stopApp(app, 10);
  }
});

test("cleanup escalates an unresponsive child and waits for its actual exit", async () => {
  const app = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stdout.write("ready");']);
  try {
    await once(app.stdout, "data");
    await stopApp(app, 10);
    assert.equal(app.signalCode, process.platform === "win32" ? "SIGTERM" : "SIGKILL");
  } finally {
    await stopApp(app, 10);
  }
});
