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
    assert.match(notLoaded, /Symbolic link skipped during folder scan/);
  }
  assert.match(notLoaded, /Replacement artwork\.png/);
  assert.match(notLoaded, /Unsupported audio\.wav/);
  assert.match(notLoaded, /Vauta currently supports MP3, M4A, and FLAC files only/);

  const loadedWarnings = await browser.text("#loaded-warning-list");
  assert.match(loadedWarnings, /Broken tags\.mp3/);
  assert.match(loadedWarnings, /Could not read ID3 tags/);
  assert.match(loadedWarnings, /Unsupported audio\.m4a/);
  assert.match(loadedWarnings, /Could not read M4A metadata/);

  await browser.pressEscape();
  const closedState = await browser.executeSync(`
    return {
      hidden: document.querySelector("#import-details-modal").classList.contains("hidden"),
      focused: document.activeElement?.id,
    };
  `);
  assert.deepEqual(closedState, { hidden: true, focused: "import-details" });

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
