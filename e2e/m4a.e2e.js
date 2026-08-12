import assert from "node:assert/strict";

const titleSelector = '#track-grid tbody tr[data-track-id] td.cell[data-key="title"]';

export async function runAlacSmoke(browser, fixture) {
  await browser.waitForText("#track-count", "1 track");
  assert.equal(fixture.codec, "alac");
  assert.equal(await browser.text(titleSelector), "Original title");

  await browser.click(titleSelector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${titleSelector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, "ALAC title");
  await browser.pressEnter();
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 1 track.");

  const saved = fixture.read(fixture.fixturePath);
  assert.equal(saved.tags.TIT2, "ALAC title");
  assert.equal(saved.audioHash, fixture.audioHash);

  await browser.click("#tools-menu-action");
  await browser.click("#clean-list");
  await browser.waitForText("#track-count", "0 tracks");
  const reopenError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", [arguments[0]])
      .then(() => done(null), error => done(String(error)));
  `, [fixture.fixturePath]);
  assert.equal(reopenError, null);
  await browser.waitForText("#track-count", "1 track");
  assert.equal(await browser.text(titleSelector), "ALAC title");
}
