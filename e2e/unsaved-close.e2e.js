import assert from "node:assert/strict";

const titleSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="title"]';

async function editTitle(browser, value) {
  await browser.click(titleSelector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${titleSelector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
  await browser.waitForText(titleSelector, value);
}

async function requestAppExit(browser) {
  const closeError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("exit-requested", null)
      .then(() => done(null), error => done(String(error)));
  `);
  assert.equal(closeError, null);
}

async function waitForModalState(browser, visible) {
  await browser.waitUntil(
    async () => {
      const classes = (await browser.attribute("#close-modal", "class")).split(/\s+/);
      return classes.includes("hidden") !== visible;
    },
    15_000,
    `Expected the unsaved-changes dialog to ${visible ? "appear" : "close"}`,
  );
}

async function waitForAppExit(app) {
  if (app.exitCode === null) {
    await Promise.race([
      new Promise(resolve => app.once("exit", resolve)),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("Vauta did not exit after discarding unsaved changes.")),
        5_000,
      )),
    ]);
  }
}

export async function runUnsavedClose(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  await editTitle(browser, "Unsaved title");

  await requestAppExit(browser);
  await waitForModalState(browser, true);
  assert.equal(await browser.text("#close-title"), "Save changes before closing?");
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");

  assert.equal(await browser.text("#close-cancel"), "Continue editing");
  await browser.waitUntil(
    async () => await browser.executeSync("return document.activeElement?.id === 'close-cancel'"),
    5000,
    "Continue editing must receive initial keyboard focus",
  );
  // The driver dispatches synthetic key events, which do not activate buttons.
  await browser.click("#close-cancel");
  await waitForModalState(browser, false);
  assert.equal(await browser.text(titleSelector), "Unsaved title");
  assert.equal(app.exitCode, null);
  assert.equal(fixture.read(fixture.fixturePath).tags.TIT2, "Original title");

  await requestAppExit(browser);
  await waitForModalState(browser, true);
  await browser.click("#close-discard");
  await waitForAppExit(app);
  assert.equal(app.exitCode, 0);

  const unchanged = fixture.read(fixture.fixturePath);
  assert.equal(unchanged.tags.TIT2, "Original title");
  assert.equal(unchanged.audioHash, fixture.audioHash);
}

export async function runCloseDuringSave(browser, fixture, { app }) {
  await browser.waitForText("#track-count", "1 track");
  await editTitle(browser, "Saved before close");
  const delayError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke("set_e2e_save_delay", { milliseconds: 300 })
      .then(() => done(null), error => done(String(error)));
  `);
  assert.equal(delayError, null);

  await browser.click("#save-all");
  await requestAppExit(browser);
  await waitForAppExit(app);

  assert.equal(app.exitCode, 0);
  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "Saved before close");
  assert.equal(saved.audioHash, fixture.audioHash);
}
