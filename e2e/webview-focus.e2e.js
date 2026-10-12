import assert from "node:assert/strict";

export async function runWebviewFocus(browser) {
  await browser.waitForText("#track-count", "1 track");
  const result = await browser.executeSync(`
    const previous = document.activeElement;
    const input = document.createElement("input");
    input.type = "text";
    document.body.append(input);
    try {
      input.focus();
      const immediate = document.activeElement === input;
      const rect = input.getBoundingClientRect();
      input.focus();
      return { immediate, afterLayout: document.activeElement === input,
        width: rect.width, height: rect.height, documentFocused: document.hasFocus() };
    } finally {
      input.remove();
      previous?.focus();
    }
  `);
  assert.equal(result.immediate, true,
    `The test webview must focus a new text input: ${JSON.stringify(result)}`);
  await browser.click('td.cell[data-key="title"]');
  const cellResult = await browser.executeSync(`
    const cell = document.querySelector('td.cell[data-key="title"]');
    const previous = document.activeElement;
    const children = [...cell.childNodes];
    const ancestors = [cell, cell.parentElement, cell.parentElement.parentElement,
      document.querySelector("#track-grid"), document.querySelector("#grid-wrap")];
    const styles = ancestors.map(element => element.getAttribute("style"));
    const input = document.createElement("input");
    input.value = "Text focus fixture";
    cell.replaceChildren(input);
    try {
      input.focus();
      const immediate = document.activeElement === input;
      const rect = input.getBoundingClientRect();
      input.focus();
      const afterLayout = document.activeElement === input;
      input.type = "text";
      input.focus();
      const afterExplicitType = document.activeElement === input;
      input.tabIndex = 0;
      input.focus();
      const afterExplicitTabIndex = document.activeElement === input;
      const trials = [];
      const trial = (name, apply, restore) => {
        apply();
        input.focus();
        trials.push({ name, focused: document.activeElement === input });
        previous?.focus();
        restore();
      };
      trial("input-style-reset", () => input.style.setProperty("all", "initial", "important"),
        () => input.removeAttribute("style"));
      const tabIndex = cell.getAttribute("tabindex");
      trial("cell-tabindex-removed", () => cell.removeAttribute("tabindex"),
        () => cell.setAttribute("tabindex", tabIndex));
      const roles = ancestors.map(element => element.getAttribute("role"));
      trial("grid-roles-removed", () => ancestors.forEach(element => element.removeAttribute("role")),
        () => ancestors.forEach((element, index) => {
          if (roles[index] !== null) element.setAttribute("role", roles[index]);
        }));
      trial("ancestor-text-selection", () => ancestors.forEach(element => {
        element.style.setProperty("user-select", "text", "important");
        element.style.setProperty("-webkit-user-select", "text", "important");
      }), () => ancestors.forEach((element, index) => {
        if (styles[index] === null) element.removeAttribute("style");
        else element.setAttribute("style", styles[index]);
      }));
      const sheets = [...document.styleSheets];
      const disabled = sheets.map(sheet => sheet.disabled);
      trial("stylesheets-disabled", () => sheets.forEach(sheet => { sheet.disabled = true; }),
        () => sheets.forEach((sheet, index) => { sheet.disabled = disabled[index]; }));
      const styleResults = [];
      for (const element of ancestors) {
        element.style.setProperty("all", "initial", "important");
        input.focus();
        styleResults.push({tag: element.tagName, id: element.id,
          focused: document.activeElement === input});
      }
      document.body.append(input);
      input.focus();
      return { immediate, afterLayout, afterExplicitType,
        afterExplicitTabIndex, trials, styleResults, outsideCell: document.activeElement === input,
        width: rect.width, height: rect.height };
    } finally {
      input.remove();
      ancestors.forEach((element, index) => {
        if (styles[index] === null) element.removeAttribute("style");
        else element.setAttribute("style", styles[index]);
      });
      cell.replaceChildren(...children);
      previous?.focus();
    }
  `);
  assert.equal(cellResult.immediate, true,
    `The test webview must focus a new cell input: ${JSON.stringify(cellResult)}`);
}
