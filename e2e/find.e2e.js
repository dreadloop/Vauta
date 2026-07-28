import assert from "node:assert/strict";

const cell = (row, key) => `#track-grid tbody tr[data-row="${row}"] td.cell[data-key="${key}"]`;

async function replaceQuery(browser, value) {
  const input = await browser.waitForElement("#find-query");
  await browser.clear(input);
  await browser.sendKeys(input, value);
}

export async function runFind(browser) {
  await browser.waitForText("#track-count", "3 tracks");
  await browser.click(cell(0, "artist"));
  assert.equal(await browser.attribute(cell(0, "artist"), "class"), "cell selected");

  await browser.pressShortcut("f");
  await browser.waitForElement("#find-query");
  assert.equal(await browser.attribute("#find-action", "aria-expanded"), "true");

  await replaceQuery(browser, "title");
  await browser.waitForText("#find-results", "1 of 3");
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
  await browser.waitForText("#find-results", "2 matches");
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

  await replaceQuery(browser, "Title 3");
  await browser.waitForText("#find-results", "1 of 1");
  assert.equal(await browser.text("td.cell.find-current"), "Title 3");

  await browser.click('#track-grid th[data-column="title"]');
  await browser.waitForText("#find-results", "1 of 1");
  assert.equal(await browser.text("td.cell.find-current"), "Title 3");

  await browser.pressEscape();
  assert.match(await browser.attribute("#find-bar", "class"), /\bhidden\b/);
  assert.equal(await browser.attribute("#find-action", "aria-expanded"), "false");
  assert.equal(await browser.executeSync("return document.querySelectorAll('td.cell.find-match').length;"), 0);
}
