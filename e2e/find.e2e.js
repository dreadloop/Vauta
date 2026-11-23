import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const cell = (row, key) => `#track-grid tbody tr[data-row="${row}"] td.cell[data-key="${key}"]`;

async function editCell(browser, row, key, value) {
  const selector = cell(row, key);
  await browser.click(selector);
  await browser.pressEnter();
  const input = await browser.waitForElement(`${selector} input`);
  await browser.clear(input);
  await browser.sendKeys(input, value);
  await browser.pressEnter();
  await browser.waitForText(selector, value);
}

async function seedDistinctBatchMetadata(browser) {
  for (const row of [1, 2]) {
    await editCell(browser, row, "title", `Title ${row + 1}`);
    await editCell(browser, row, "artist", `Artist ${row + 1}`);
    await editCell(browser, row, "album", `Album ${row + 1}`);
  }
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 2 tracks.");
}

async function setFindQuery(browser, value) {
  const input = await browser.waitForElement("#find-query");
  await browser.clear(input);
  await browser.sendKeys(input, value);
}

async function setReplacement(browser, value) {
  const input = await browser.waitForElement("#replace-query");
  await browser.clear(input);
  await browser.sendKeys(input, value);
}

async function setFindField(browser, field) {
  const changed = await browser.executeSync(`
    const select = document.querySelector("#find-field");
    if (!select) return false;
    select.value = arguments[0];
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  `, [field]);
  assert.equal(changed, true);
}

async function reopenTracks(browser, paths) {
  await browser.click("#clean-list");
  await browser.waitForText("#track-count", "0 tracks");
  const reopenError = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    window.__TAURI__.event.emit("open-paths", arguments[0])
      .then(() => done(null), error => done(String(error)));
  `, [paths]);
  assert.equal(reopenError, null);
  await browser.waitForText("#track-count", "3 tracks");
}

// The app retains button focus after a sort click, and the reset sort indicator
// depends on :focus-within. WebKit only applies that styling while the native
// window is the active one. The harness activates the window before every
// journey; re-assert focus here because back-to-back journeys may have let the
// window lose it again before asserting focus-dependent presentation.
async function revealMainWindow(browser) {
  await browser.activateWindow();
}

async function checkFindControls(browser, fixture) {
  const originallyDark = await browser.executeSync('return document.documentElement.classList.contains("dark");');
  for (const theme of ["light", "dark"]) {
    await browser.executeSync('document.documentElement.classList.toggle("dark", arguments[0] === "dark");', [theme]);
    let expandedWidth;
    for (const expanded of [true, false]) {
      if (!expanded) await browser.click("#toggle-replace");
      await browser.click("#find-match-case");
      // WebDriver dispatches synthetic keys without native button activation.
      // Check keyboard focus presentation separately from click activation.
      await browser.activateWindow();
      await browser.executeSync('document.querySelector("#find-match-case").focus();');
      await browser.pressEnter();
      assert.equal(await browser.attribute("#find-match-case", "aria-pressed"), "true");
      await browser.waitUntil(async () => await browser.executeSync(`
        return !document.getAnimations().some(animation => animation.effect?.target?.closest?.("#find-bar"));
      `), 5000, "Find control transitions did not finish");
      const view = await browser.executeSync(`
        const read = id => {
          const node = document.getElementById(id), style = getComputedStyle(node), rect = node.getBoundingClientRect();
          return { width: rect.width, height: rect.height, left: rect.left, right: rect.right,
            border: style.borderTopColor, fill: style.backgroundColor, color: style.color, outline: style.outlineStyle };
        };
        return { toggle: read("toggle-replace"), matchCase: read("find-match-case"), field: read("find-field"), find: read("find-action"),
          label: document.querySelector("#toggle-replace span")?.textContent,
          iconTransform: getComputedStyle(document.querySelector("#toggle-replace svg")).transform,
          placeholder: document.querySelector("#find-query").placeholder,
          dividerCount: document.querySelectorAll("#find-bar .find-divider").length,
          actionIcons: [...document.querySelectorAll(".replace-row button")].every(button => button.firstElementChild?.matches("svg[aria-hidden=true]")),
          leadingIcon: document.querySelector("#toggle-replace").firstElementChild.tagName.toLowerCase() === "svg",
          focused: document.activeElement.id, viewport: innerWidth };
      `);
      assert.equal(view.label, "Replace");
      assert.equal(view.focused, "find-match-case");
      assert.equal(view.matchCase.outline, "solid");
      assert.notEqual(view.matchCase.border, view.field.border);
      assert.notEqual(view.matchCase.fill, view.field.fill);
      assert.equal(view.matchCase.height, view.field.height);
      assert.equal(view.toggle.height, view.field.height);
      assert(view.matchCase.right <= view.toggle.left && view.toggle.right <= view.viewport, JSON.stringify(view));
      assert.equal(view.toggle.border, view.matchCase.border);
      assert.match(view.toggle.border, /^(?:rgba\(0, 0, 0, 0\)|transparent)$/);
      assert.equal(view.placeholder, "Find text");
      assert.equal(view.dividerCount, 1);
      assert.equal(view.actionIcons, true);
      assert.equal(view.toggle.color, expanded ? view.matchCase.color : view.field.color);
      assert.notEqual(view.toggle.fill, view.find.fill, "Replace must remain distinct from Find's neutral fill");
      if (expanded) assert.notEqual(view.toggle.fill, view.field.fill);
      assert.equal(view.iconTransform, "none");
      assert.equal(view.leadingIcon, true);
      if (expanded) expandedWidth = view.toggle.width;
      else assert.equal(view.toggle.width, expandedWidth, "Replace must keep its width when collapsed");
      if (process.env.VAUTA_E2E_SCREENSHOT_DIR && fixture.format === "mp3") {
        const directory = path.resolve(process.env.VAUTA_E2E_SCREENSHOT_DIR);
        mkdirSync(directory, { recursive: true });
        const data = await browser.request("GET", browser.sessionPath("/screenshot"));
        writeFileSync(path.join(directory, `find-controls-${theme}-${expanded ? "expanded" : "collapsed"}.png`), Buffer.from(data, "base64"));
      }
      await browser.click("#find-match-case");
      assert.equal(await browser.attribute("#find-match-case", "aria-pressed"), "false");
    }
    await browser.click("#toggle-replace");
  }
  await browser.executeSync('document.documentElement.classList.toggle("dark", arguments[0]);', [originallyDark]);
}

export async function runFind(browser, fixture) {
  await browser.waitForText("#track-count", "3 tracks");
  if (fixture.seedDistinctBatchMetadata) await seedDistinctBatchMetadata(browser);
  await browser.click("#find-menu-action");
  assert.equal(await browser.attribute("#find-menu-action", "aria-expanded"), "true");
  assert.match(await browser.text('#find-menu [data-find-mode="replace"] kbd'), /^⇧⌘F$|Shift\+F$/);
  assert.equal(await browser.executeSync(`
    const menu = document.querySelector("#find-menu");
    const rect = menu.getBoundingClientRect();
    const topmost = document.elementFromPoint(rect.left + (rect.width / 2), rect.bottom - 8);
    return topmost?.closest("#find-menu") === menu;
  `), true);
  await browser.click('#find-menu [data-find-mode="replace"]');
  assert.doesNotMatch(await browser.attribute("#replace-row", "class"), /\bhidden\b/);
  await checkFindControls(browser, fixture);
  const findLayout = await browser.executeSync(`
    const find = document.querySelector("#find-query").getBoundingClientRect();
    const replace = document.querySelector("#replace-query").getBoundingClientRect();
    const content = document.querySelector(".find-content").getBoundingClientRect();
    return {
      findLeft: find.left,
      findWidth: find.width,
      replaceLeft: replace.left,
      replaceWidth: replace.width,
      contentCenter: content.left + (content.width / 2),
      viewportCenter: innerWidth / 2,
      viewportWidth: innerWidth,
    };
  `);
  assert(Math.abs(findLayout.findWidth - Math.min(336, Math.max(138, findLayout.viewportWidth * 0.276 - (findLayout.viewportWidth <= 820 ? 60 : 80)))) < 1);
  assert(Math.abs(findLayout.findLeft - findLayout.replaceLeft) < 1);
  assert(Math.abs(findLayout.findWidth - findLayout.replaceWidth) < 1);
  assert(Math.abs(findLayout.contentCenter - findLayout.viewportCenter) < 1);
  await setReplacement(browser, "temporary");
  await browser.click("#toggle-replace");
  assert.match(await browser.attribute("#replace-row", "class"), /\bhidden\b/);
  assert.equal(await browser.executeSync('return document.querySelector("#replace-query").value;'), "");
  await browser.click("#toggle-replace");
  await browser.pressEscape();
  assert.equal(await browser.executeSync('return document.querySelector("#replace-query").value;'), "");

  await browser.click(cell(0, "artist"));
  assert.equal(await browser.attribute(cell(0, "artist"), "class"), "cell selected");

  await browser.pressShortcut("f");
  await browser.waitForElement("#find-query");
  assert.equal(await browser.attribute("#find-action", "aria-expanded"), "true");
  let openFind;
  // Wait out the background transition before comparing the two halves.
  await browser.waitUntil(async () => {
    openFind = await browser.executeSync(`return {
      results: document.querySelector("#find-results").textContent,
      query: document.querySelector("#find-query").value,
      main: getComputedStyle(document.querySelector("#find-action")).backgroundColor,
      menu: getComputedStyle(document.querySelector("#find-menu-action")).backgroundColor,
      moving: document.getAnimations().some(animation => animation.effect?.target?.closest?.(".find-toolbar")),
      fieldLeft: document.querySelector("#find-query").getBoundingClientRect().left,
    };`);
    return !openFind.moving;
  }, 5000, "Find button transitions did not finish");
  if (!openFind.query) assert.equal(openFind.results, "", "An empty query must not show result text");
  assert.equal(openFind.menu, openFind.main, `Find and its options arrow must share the open fill: ${JSON.stringify(openFind)}`);
  assert.doesNotMatch(openFind.main, /^(?:rgba\(0, 0, 0, 0\)|oklab\(0 0 0 \/ 0\)|transparent)$/);

  await setFindQuery(browser, "title");
  await browser.pressShortcut("a");
  assert.deepEqual(await browser.executeSync(`
    const input = document.querySelector("#find-query");
    return [input.selectionStart, input.selectionEnd, input.value.length];
  `), [0, 5, 5]);
  await browser.waitForText("#find-results", "1 of 3");
  // The toolbar toggles both modes; the keyboard shortcut keeps Find open.
  await browser.click("#find-action");
  assert.match(await browser.attribute("#find-bar", "class"), /\bhidden\b/);
  assert.equal(await browser.attribute("#find-action", "aria-expanded"), "false");
  assert.equal(await browser.executeSync("return document.querySelectorAll('td.cell.find-match').length;"), 0);
  await browser.click("#find-action");
  await browser.waitForText("#find-results", "1 of 3");
  assert.equal(await browser.executeSync('return document.querySelector("#find-query").value;'), "title");
  await browser.click("#toggle-replace");
  await setReplacement(browser, "temporary");
  await browser.click("#find-action");
  assert.match(await browser.attribute("#find-bar", "class"), /\bhidden\b/);
  assert.match(await browser.attribute("#replace-row", "class"), /\bhidden\b/);
  assert.equal(await browser.executeSync('return document.querySelector("#replace-query").value;'), "");
  await browser.click("#find-action");
  await browser.executeSync('document.querySelector("#find-next").focus();');
  await browser.pressShortcut("f");
  assert.doesNotMatch(await browser.attribute("#find-bar", "class"), /\bhidden\b/);
  assert.equal(await browser.executeSync('return document.activeElement.id;'), "find-query");
  await browser.click("#close-find");
  assert.match(await browser.attribute("#find-bar", "class"), /\bhidden\b/);
  await browser.click("#find-action");
  await browser.pressShortcut("f");

  const countLayout = await browser.executeSync(`
    const field = document.querySelector("#find-query").getBoundingClientRect();
    const count = document.querySelector("#find-results").getBoundingClientRect();
    return {fieldLeft: field.left, fieldMiddle: field.top + field.height / 2, countRight: count.right,
      countLeft: count.left, countMiddle: count.top + count.height / 2};
  `);
  // The count hangs left of the field, so results never move the controls.
  assert(Math.abs(countLayout.fieldLeft - openFind.fieldLeft) < 0.5, `Find moved when results appeared: ${JSON.stringify({ openFind, countLayout })}`);
  assert(countLayout.countRight <= countLayout.fieldLeft - 8 && countLayout.countLeft >= 0, JSON.stringify(countLayout));
  assert(Math.abs(countLayout.countMiddle - countLayout.fieldMiddle) < 1, JSON.stringify(countLayout));
  assert.equal(await browser.text("td.cell.find-current"), "Original title");
  assert.match(await browser.attribute(cell(0, "artist"), "class"), /\bselected\b/);

  await browser.pressEnter();
  await browser.waitForText("#find-results", "2 of 3");
  assert.equal(await browser.text("td.cell.find-current"), "Title 2");

  await browser.click("td.cell.find-current");
  await browser.pressEnter();
  const editedMatch = await browser.waitForElement("td.cell.find-current input");
  await browser.clear(editedMatch);
  await browser.sendKeys(editedMatch, "Renamed 2");
  await browser.pressEnter();
  await browser.waitForText("#find-results", "2 matching fields");
  assert.equal(await browser.executeSync("return document.querySelectorAll('td.cell.find-current').length;"), 0);
  assert.equal(await browser.text("td.cell.selected"), "Renamed 2");

  await browser.click("#find-next");
  await browser.waitForText("#find-results", "2 of 2");
  assert.equal(await browser.text("td.cell.find-current"), "Title 3");

  const shiftedEnterHandled = await browser.executeSync(`
    const input = document.querySelector("#find-query");
    return input && !input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true
    }));
  `);
  assert.equal(shiftedEnterHandled, true);
  await browser.waitForText("#find-results", "1 of 2");
  assert.equal(await browser.text("td.cell.find-current"), "Original title");

  await setFindQuery(browser, "Title 3");
  await browser.waitForText("#find-results", "1 of 1");
  assert.equal(await browser.text("td.cell.find-current"), "Title 3");

  const titleHeader = '#track-grid th[data-column="title"]';
  const titleSortButton = `${titleHeader} .column-sort`;
  const artistSortButton = '#track-grid th[data-column="artist"] .column-sort';
  assert.equal(await browser.executeSync(`
    const button = document.querySelector(arguments[0]);
    button.focus();
    return document.activeElement === button;
  `, [artistSortButton]), true);
  await revealMainWindow(browser);
  await browser.click(titleSortButton);
  assert.equal(await browser.attribute(titleHeader, "aria-sort"), "ascending");
  await browser.waitUntil(async () => await browser.executeSync(`
    return getComputedStyle(document.querySelector(arguments[0])).opacity;
  `, [`${titleHeader} .sort-indicator`]) === "1", 5_000,
  "Expected the ascending sort indicator to become fully visible");
  const ascendingPresentation = await browser.executeSync(`
    const header = document.querySelector(arguments[0]);
    const inactive = document.querySelector(arguments[1]);
    const indicator = header.querySelector(".sort-indicator");
    return {
      activeBackground: getComputedStyle(header).backgroundColor,
      inactiveBackground: getComputedStyle(inactive).backgroundColor,
      indicatorOpacity: getComputedStyle(indicator).opacity,
      indicatorColor: getComputedStyle(indicator).color,
      labelColor: getComputedStyle(header.querySelector(".column-sort-label")).color,
    };
  `, [titleHeader, '#track-grid th[data-column="artist"]']);
  assert.notEqual(ascendingPresentation.activeBackground, ascendingPresentation.inactiveBackground);
  assert.equal(ascendingPresentation.indicatorOpacity, "1");
  assert.equal(ascendingPresentation.indicatorColor, ascendingPresentation.labelColor);

  await browser.click(titleSortButton);
  assert.equal(await browser.attribute(titleHeader, "aria-sort"), "descending");
  await browser.waitUntil(async () => await browser.executeSync(`
    return getComputedStyle(document.querySelector(arguments[0])).transform;
  `, [`${titleHeader} .sort-indicator`]) !== "none", 5_000,
  "Expected the descending sort indicator to rotate");
  assert.notEqual(await browser.executeSync(`
    return getComputedStyle(document.querySelector(arguments[0])).transform;
  `, [`${titleHeader} .sort-indicator`]), "none");

  // A real mouse click, unlike Element Click, sends the mousedown that marks focus from the pointer.
  await browser.mouseClick(titleSortButton);
  assert.equal(await browser.attribute(titleHeader, "aria-sort"), null);
  await browser.waitUntil(async () => await browser.executeSync(`
    return getComputedStyle(document.querySelector(arguments[0])).backgroundColor
      === getComputedStyle(document.querySelector(arguments[1])).backgroundColor;
  `, [titleHeader, '#track-grid th[data-column="artist"]']), 5_000,
  "Expected the reset sort header to return to its inactive background");
  const resetPresentation = await browser.executeSync(`
    const header = document.querySelector(arguments[0]);
    const inactive = document.querySelector(arguments[1]);
    return {
      background: getComputedStyle(header).backgroundColor,
      inactiveBackground: getComputedStyle(inactive).backgroundColor,
    };
  `, [titleHeader, '#track-grid th[data-column="artist"]']);
  assert.equal(resetPresentation.background, resetPresentation.inactiveBackground);
  const resetIndicatorOpacity = () => browser.executeSync(`
    const header = document.querySelector(arguments[0]);
    return getComputedStyle(header.querySelector(".sort-indicator")).opacity;
  `, [titleHeader]);
  assert.equal(await browser.executeSync(`
    return document.activeElement === document.querySelector(arguments[0]);
  `, [titleSortButton]), true, "The reset header keeps focus");
  await browser.movePointerTo("#track-count");
  await browser.waitUntil(async () => !await browser.executeSync(`
    return document.querySelector(arguments[0]).matches(":hover");
  `, [titleHeader]), 5_000, "Expected the pointer to leave the Title header");
  assert.equal(await resetIndicatorOpacity(), "0", "The chevron stays hidden after the pointer leaves the still-focused header");
  // macOS WebKit Tab skips buttons unless Full Keyboard Access is on, so focus
  // moves away and back directly, as keyboard focus does.
  assert.equal(await browser.executeSync(`
    document.querySelector(arguments[0]).focus();
    document.querySelector(arguments[1]).focus();
    return document.activeElement === document.querySelector(arguments[1]);
  `, [artistSortButton, titleSortButton]), true, "Focus returns to the Title sort button");
  await browser.waitUntil(async () => await resetIndicatorOpacity() === "0.55", 5_000,
    "Expected the dimmed sort preview once focus returns without a mouse click");

  await browser.click(titleSortButton);
  assert.equal(await browser.attribute(titleHeader, "aria-sort"), "ascending");
  await browser.waitForText("#find-results", "1 of 1");
  assert.equal(await browser.text("td.cell.find-current"), "Title 3");

  await browser.pressEscape();
  assert.match(await browser.attribute("#find-bar", "class"), /\bhidden\b/);
  assert.equal(await browser.attribute("#find-action", "aria-expanded"), "false");
  assert.equal(await browser.executeSync("return document.querySelectorAll('td.cell.find-match').length;"), 0);

  await browser.click(cell(0, "artist"));
  const selectionBeforeReplace = await browser.executeSync(`
    const selected = document.querySelector("td.cell.selected");
    return selected ? selected.closest("tr").dataset.trackId + ":" + selected.dataset.key : null;
  `);
  await browser.pressShortcut("f", { shift: true });
  assert.doesNotMatch(await browser.attribute("#replace-row", "class"), /\bhidden\b/);
  assert.equal(await browser.attribute("#toggle-replace", "aria-expanded"), "true");

  await setFindQuery(browser, "title");
  await browser.waitForText("#find-results", "1 of 2");
  await browser.click("#find-match-case");
  assert.equal(await browser.attribute("#find-match-case", "aria-pressed"), "true");
  await browser.waitForText("#find-results", "1 of 1");
  assert.equal(await browser.text("td.cell.find-current"), "Original title");

  await setReplacement(browser, "name");
  await browser.click("#replace-current");
  await browser.waitForText("#status", "Replaced text in 1 field across 1 track.");
  await browser.waitForText("#find-results", "No matching fields");
  assert.equal(await browser.text(cell(0, "title")), "Original name");

  await browser.click("#find-match-case");
  assert.equal(await browser.attribute("#find-match-case", "aria-pressed"), "false");
  await browser.waitForText("#find-results", "1 of 1");
  await setReplacement(browser, "Cut");
  await browser.click("#replace-current");
  await browser.waitForText("#status", "Replaced text in 1 field across 1 track.");
  await browser.waitForText("#find-results", "No matching fields");
  assert.equal(await browser.text(cell(2, "title")), "Cut 3");

  await setFindField(browser, "artist");
  await setFindQuery(browser, "artist");
  await browser.waitForText("#find-results", "1 of 3");
  await setReplacement(browser, "Performer");
  await browser.waitForText("#replace-all", "Replace all (3)");
  await browser.click("#replace-all");
  await browser.waitForText("#status", "Replaced text in 3 fields across 3 tracks.");
  // The FLAC fixture stores two artists, which the grid shows as "A; B".
  const originalArtist = fixture.read(fixture.trackFixtures[0].path).tags.TPE1.split("\0").join("; ");
  const replacedArtist = originalArtist.replaceAll("artist", "Performer");
  const expectedArtists = [replacedArtist, "Performer 2", "Performer 3"];
  for (let row = 0; row < 3; row += 1) await browser.waitForText(cell(row, "artist"), expectedArtists[row]);

  const selectionAfterReplace = await browser.executeSync(`
    const selected = document.querySelector("td.cell.selected");
    return selected ? selected.closest("tr").dataset.trackId + ":" + selected.dataset.key : null;
  `);
  assert.equal(selectionAfterReplace, selectionBeforeReplace);

  await browser.click("#undo-action");
  await browser.waitForText(cell(0, "artist"), originalArtist);
  await browser.waitForText(cell(1, "artist"), "Artist 2");
  await browser.waitForText(cell(2, "artist"), "Artist 3");
  await browser.click("#redo-action");
  await browser.waitForText(cell(0, "artist"), replacedArtist);
  await browser.waitForText(cell(1, "artist"), "Performer 2");
  await browser.waitForText(cell(2, "artist"), "Performer 3");

  await browser.pressEscape();
  assert.equal(await browser.executeSync('return document.querySelector("#replace-query").value;'), "");
  await browser.click("#save-all");
  await browser.waitForText("#status", "Saved 3 tracks.");
  const expectedTitles = ["Original name", "Renamed 2", "Cut 3"];
  fixture.trackFixtures.forEach((track, index) => {
    const saved = fixture.read(track.path);
    assert.equal(saved.tags.TIT2, expectedTitles[index]);
    assert.equal(saved.tags.TPE1, expectedArtists[index]);
    assert.equal(saved.audioHash, track.audioHash);
  });

  await reopenTracks(browser, fixture.fixturePaths);
  const reopenedValues = [
    { title: "Cut 3", artist: "Performer 3" },
    { title: "Original name", artist: replacedArtist },
    { title: "Renamed 2", artist: "Performer 2" },
  ];
  for (let row = 0; row < 3; row += 1) {
    assert.equal(await browser.text(cell(row, "title")), reopenedValues[row].title);
    assert.equal(await browser.text(cell(row, "artist")), reopenedValues[row].artist);
  }
}
