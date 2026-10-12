import assert from "node:assert/strict";

export async function runWebviewFocus(browser) {
  await browser.waitForText("#track-count", "1 track");
  await browser.click('td.cell[data-key="title"]');
  const result = await browser.executeSync(`
    const cell = document.querySelector('td.cell[data-key="title"]');
    const previous = document.activeElement;
    const children = [...cell.childNodes];
    const startupMode = document.documentElement.dataset.startupMode;
    const input = document.createElement("input");
    input.value = "Text focus fixture";
    cell.replaceChildren(input);
    try {
      input.focus();
      const focused = document.activeElement === input;
      const visibility = getComputedStyle(input).visibility;
      delete document.documentElement.dataset.startupMode;
      const pendingRectCount = input.getClientRects().length;
      document.documentElement.dataset.startupMode = "recovery";
      const recoveryRectCount = input.getClientRects().length;
      document.documentElement.dataset.startupMode = startupMode;
      input.focus();
      return { focused, pendingRectCount, recoveryRectCount,
        restoredFocus: document.activeElement === input,
        startupMode: document.documentElement.dataset.startupMode,
        visibility,
        startupGateMatches: document.documentElement.matches(':not([data-startup-mode="editor"]):not([data-startup-mode="recovery"])'),
        ancestors: [input, cell, cell.parentElement, cell.parentElement.parentElement,
          document.querySelector("#track-grid"), document.querySelector("#grid-wrap"), document.body,
          document.documentElement].map(element => ({tag: element.tagName, id: element.id,
            visibility: getComputedStyle(element).visibility, display: getComputedStyle(element).display})) };
    } finally {
      document.documentElement.dataset.startupMode = startupMode;
      cell.replaceChildren(...children);
      previous?.focus();
    }
  `);
  assert.equal(result.visibility, "visible", `The cell editor must inherit visible startup state: ${JSON.stringify(result)}`);
  assert.equal(result.pendingRectCount, 0, "Startup must remove the editor from layout until its mode is known");
  assert.equal(result.recoveryRectCount, 0, "Recovery must remove the editing grid from layout");
  assert.equal(result.restoredFocus, true, "The editor must receive focus after leaving pending and recovery modes");
  assert.equal(result.focused, true,
    `The test webview must focus a new cell input: ${JSON.stringify(result)}`);
}
