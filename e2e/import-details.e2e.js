import assert from "node:assert/strict";

export async function runImportDetails(browser) {
  const withSymlinks = process.platform !== "win32";
  const skipped = withSymlinks ? 4 : 2;
  await browser.waitForText("#track-count", "3 tracks");
  await browser.waitForText(
    "#status",
    `Loaded 3 tracks after scanning ${withSymlinks ? 7 : 5} files. ${skipped} items were not loaded. 2 tracks loaded with unreadable metadata and cannot be saved.`,
  );

  await browser.click("#import-details");
  await browser.waitForText("#not-loaded-title", `Not loaded (${skipped})`);
  await browser.waitForText("#loaded-warning-title", "Loaded with warnings (2)");

  const notLoaded = await browser.text("#not-loaded-list");
  if (withSymlinks) {
    assert.match(notLoaded, /Linked audio\.mp3/);
    assert.match(notLoaded, /Dangling audio\.mp3/);
    assert.match(notLoaded, /Symbolic link skipped/);
  }
  assert.match(notLoaded, /Replacement artwork\.png/);
  assert.match(notLoaded, /Unsupported audio\.wav/);
  assert.match(notLoaded, /Open an MP3, M4A, or FLAC file/);

  const loadedWarnings = await browser.text("#loaded-warning-list");
  assert.match(loadedWarnings, /Broken tags\.mp3/);
  assert.match(loadedWarnings, /Could not read ID3 tags/);
  assert.match(loadedWarnings, /Unsupported audio\.m4a/);
  assert.match(loadedWarnings, /Could not read M4A metadata/);

  const diagnostic = await browser.executeSync(`
    const details = document.querySelector("#loaded-warning-list .error-diagnostic");
    return details && {
      open: details.open,
      summary: details.parentElement.querySelector(".import-issue-reason").textContent,
      original: details.querySelector("p").textContent,
    };
  `);
  assert(diagnostic, "Unreadable metadata must retain diagnostic details");
  assert.equal(diagnostic.open, false);
  assert.notEqual(diagnostic.summary, diagnostic.original);
  await browser.click("#loaded-warning-list .error-diagnostic summary");
  await browser.waitUntil(async () => await browser.executeSync('return document.querySelector("#loaded-warning-list .error-diagnostic").open'), 5000, "Native details must expand");

  await browser.pressEscape();
  const closedState = await browser.executeSync(`
    return {
      hidden: document.querySelector("#import-details-modal").classList.contains("hidden"),
      focused: document.activeElement?.id,
    };
  `);
  assert.deepEqual(closedState, { hidden: true, focused: "import-details" });

  // In the smallest window at 150% zoom the dialog still fits centered inside
  // the backdrop's padding.
  const resize = (command, args) => browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.core.invoke(arguments[0], arguments[1])
      .then(() => requestAnimationFrame(() => requestAnimationFrame(() => done(null))), error => done(String(error)));
  `, [command, args]);
  assert.equal(await resize("set_e2e_zoom_window_size", { width: 960, height: 480 }), null);
  assert.equal(await resize("set_zoom", { percent: 150 }), null);
  await browser.click("#import-details");
  await browser.waitForText("#import-details-title", "Import details");
  const margins = await browser.executeSync(`
    const card = document.querySelector("#import-details-modal .modal-card").getBoundingClientRect();
    return { left: Math.round(card.left), right: Math.round(innerWidth - card.right) };
  `);
  assert.deepEqual(margins, { left: 24, right: 24 }, "The dialog must stay centered in a narrow, zoomed window");
  await browser.pressEscape();
  assert.equal(await resize("set_zoom", { percent: 100 }), null);
  assert.equal(await resize("set_e2e_zoom_window_size", { width: 1240, height: 720 }), null);

  const rawError = "Could not change zoom: diagnostic <not markup> & original detail";
  const emitted = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("zoom-error", arguments[0]).then(() => done(null), error => done(String(error)));
  `, [rawError]);
  assert.equal(emitted, null);
  await browser.waitForText("#status", "Could not change zoom.");
  await browser.click("#import-details");
  await browser.waitForText("#import-details-title", "Error details");
  assert.equal(await browser.text("#not-loaded-list .import-issue-reason"), rawError);
  assert.equal(await browser.executeSync('return document.querySelector("#not-loaded-list .import-issue-reason").children.length'), 0);
  await browser.pressEscape();

  const usableTrack = await browser.executeSync(`
    const rows = [...document.querySelectorAll("#track-grid tbody tr[data-track-id]")];
    const row = rows.find(candidate => candidate.querySelector('[data-key="filename"]')?.textContent === "Golden Path");
    if (!row) return false;
    const title = row.querySelector('[data-key="title"]');
    title.click();
    title.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    return Boolean(title.querySelector("input"));
  `);
  assert.equal(usableTrack, true, "Expected the supported MP3 row to remain editable");
}
