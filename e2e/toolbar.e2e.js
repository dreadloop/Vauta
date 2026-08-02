import assert from "node:assert/strict";

async function setCssViewportWidth(browser, width) {
  let driverScale = 1;
  for (let attempt = 0; attempt < 2; attempt++) {
    await browser.setWindowRect(Math.round(width * driverScale), Math.round(720 * driverScale));
    const actualWidth = await browser.executeSync("return innerWidth;");
    if (Math.abs(actualWidth - width) <= 1) return;
    driverScale *= width / actualWidth;
  }
  assert.fail(`WebDriver could not size the viewport to ${width}px`);
}

async function toolbarSnapshot(browser, width) {
  await setCssViewportWidth(browser, width);
  return browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const toolbar = document.querySelector("#app-toolbar");
      const toolbarRect = toolbar.getBoundingClientRect();
      const statusRect = document.querySelector("body > footer").getBoundingClientRect();
      const persistent = ["open-directory", "find-action", "find-menu-action", "tools-menu-action", "undo-action", "redo-action", "save-all", "settings-action"]
        .map(id => document.querySelector("#" + id));
      const inside = element => {
        const rect = element.getBoundingClientRect();
        return rect.left >= toolbarRect.left && rect.right <= toolbarRect.right
          && rect.top >= toolbarRect.top && rect.bottom <= toolbarRect.bottom;
      };
      done({
        width: innerWidth,
        height: toolbarRect.height,
        persistentVisible: persistent.every(element => getComputedStyle(element).display !== "none" && inside(element)),
        withinViewport: toolbarRect.left >= 0 && toolbarRect.right <= innerWidth,
        statusBarInside: statusRect.left >= 0 && statusRect.right <= innerWidth
          && statusRect.top >= toolbarRect.bottom && statusRect.bottom <= innerHeight,
        findVisible: !document.querySelector(".find-toolbar").classList.contains("hidden"),
        selectionHidden: document.querySelector("#selection-toolbar").classList.contains("hidden"),
        brandIconVisible: getComputedStyle(document.querySelector(".brand img")).display !== "none",
        compactLabels: getComputedStyle(document.querySelector(".brand-name")).display === "none"
          && getComputedStyle(document.querySelector("#save-label")).display === "none",
      });
    }));
  `);
}

export async function runResponsiveToolbar(browser) {
  await browser.waitForText("#track-count", "1 track");
  const snapshots = [];
  for (const width of [1400, 1300, 1240, 1180, 1120, 1040, 960, 880, 800, 760]) {
    snapshots.push(await toolbarSnapshot(browser, width));
  }

  for (const snapshot of snapshots) {
    assert.equal(snapshot.height, 48, `toolbar height changed at ${snapshot.width}px`);
    assert(snapshot.persistentVisible, `a primary action left the toolbar at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.withinViewport, `toolbar buttons left the viewport at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.statusBarInside, `status bar left the window at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.findVisible, `Find disappeared at ${snapshot.width}px`);
    assert(snapshot.selectionHidden, `selection tools appeared without a selection at ${snapshot.width}px`);
    assert(snapshot.brandIconVisible, `brand icon disappeared at ${snapshot.width}px`);
  }

  const defaultLayout = snapshots.find(snapshot => snapshot.width === 1240);
  assert.equal(defaultLayout?.compactLabels, false);
  assert.equal(snapshots.at(-1).compactLabels, true);

  await browser.click('tbody td.cell[data-key="title"]');
  const selectionLayout = await browser.executeSync(`
    const toolbar = document.querySelector("#app-toolbar").getBoundingClientRect();
    const selection = document.querySelector("#selection-toolbar");
    const actions = [...selection.querySelectorAll("button")];
    return {
      findHidden: document.querySelector(".find-toolbar").classList.contains("hidden"),
      selectionVisible: !selection.classList.contains("hidden"),
      count: document.querySelector("#selection-count").textContent,
      actionsInside: actions.every(action => {
        const rect = action.getBoundingClientRect();
        return rect.left >= toolbar.left && rect.right <= toolbar.right
          && rect.top >= toolbar.top && rect.bottom <= toolbar.bottom;
      }),
      enabled: Object.fromEntries(actions.map(action => [action.id, !action.disabled])),
    };
  `);
  assert.equal(selectionLayout.findHidden, true);
  assert.equal(selectionLayout.selectionVisible, true);
  assert.equal(selectionLayout.count, "1 cell");
  assert(selectionLayout.actionsInside, `selection actions overflowed: ${JSON.stringify(selectionLayout)}`);
  assert.equal(selectionLayout.enabled["copy-selected"], true);
  assert.equal(selectionLayout.enabled["clear-tag"], true);
  assert.equal(selectionLayout.enabled["remove-rows"], true);
  await browser.click("#clear-selection-action");
  assert.equal(await browser.executeSync(`return document.querySelector(".find-toolbar").classList.contains("hidden");`), false);

  await browser.click("#settings-action");
  await browser.waitUntil(
    async () => await browser.executeSync(`return document.activeElement?.id === "dark-mode";`),
    2_000,
    "Expected the dark-mode switch to receive focus when Settings opened",
  );
  const initialSettings = await browser.executeSync(`
    const panel = document.querySelector("#settings-panel");
    const rect = panel.getBoundingClientRect();
    return {
      expanded: document.querySelector("#settings-action").getAttribute("aria-expanded"),
      hidden: panel.classList.contains("hidden"),
      focused: document.activeElement?.id,
      darkMode: document.querySelector("#dark-mode").checked,
      stored: localStorage.getItem("vauta-dark-mode"),
      withinViewport: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
    };
  `);
  assert.equal(initialSettings.expanded, "true");
  assert.equal(initialSettings.hidden, false);
  assert.equal(initialSettings.focused, "dark-mode");
  assert(initialSettings.withinViewport, "settings panel left the minimum-size viewport");

  await browser.click(".settings-switch");
  await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    requestAnimationFrame(() => requestAnimationFrame(done));
  `);
  const toggledTheme = await browser.executeSync(`return {
    checked: document.querySelector("#dark-mode").checked,
    dark: document.documentElement.classList.contains("dark"),
    stored: localStorage.getItem("vauta-dark-mode"),
    panelHidden: document.querySelector("#settings-panel").classList.contains("hidden"),
    expanded: document.querySelector("#settings-action").getAttribute("aria-expanded"),
  };`);
  assert.equal(toggledTheme.checked, !initialSettings.darkMode);
  assert.equal(toggledTheme.dark, !initialSettings.darkMode);
  assert.equal(toggledTheme.stored, String(!initialSettings.darkMode));
  assert.equal(toggledTheme.panelHidden, false);
  assert.equal(toggledTheme.expanded, "true");

  await browser.click(".settings-switch");
  await browser.executeSync(`
    if (arguments[0] === null) localStorage.removeItem("vauta-dark-mode");
    else localStorage.setItem("vauta-dark-mode", arguments[0]);
  `, [initialSettings.stored]);
  await browser.pressEscape();
  const dismissedSettings = await browser.executeSync(`return {
    hidden: document.querySelector("#settings-panel").classList.contains("hidden"),
    expanded: document.querySelector("#settings-action").getAttribute("aria-expanded"),
    focused: document.activeElement?.id,
    darkMode: document.querySelector("#dark-mode").checked,
    stored: localStorage.getItem("vauta-dark-mode"),
  };`);
  assert.equal(dismissedSettings.hidden, true);
  assert.equal(dismissedSettings.expanded, "false");
  assert.equal(dismissedSettings.focused, "settings-action");
  assert.equal(dismissedSettings.darkMode, initialSettings.darkMode);
  assert.equal(dismissedSettings.stored, initialSettings.stored);

  await browser.pressShortcut("f", { shift: true });
  const findLayout = await browser.executeSync(`
    const firstRow = document.querySelector("#find-bar .find-row");
    const find = document.querySelector("#find-query").getBoundingClientRect();
    const replace = document.querySelector("#replace-query").getBoundingClientRect();
    const content = document.querySelector(".find-content").getBoundingClientRect();
    return {
      controlsInViewport: [...firstRow.children].every(control => {
        const rect = control.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth;
      }),
      findLeft: find.left,
      findWidth: find.width,
      replaceLeft: replace.left,
      replaceWidth: replace.width,
      contentCenter: content.left + (content.width / 2),
      viewportCenter: innerWidth / 2,
      viewportWidth: innerWidth,
    };
  `);
  assert(findLayout.controlsInViewport, "Find controls overflowed at the minimum window width");
  assert(Math.abs(findLayout.findWidth - Math.min(336, Math.max(180, findLayout.viewportWidth * 0.276))) < 1);
  assert(Math.abs(findLayout.findLeft - findLayout.replaceLeft) < 1);
  assert(Math.abs(findLayout.findWidth - findLayout.replaceWidth) < 1);
  assert(Math.abs(findLayout.contentCenter - findLayout.viewportCenter) < 1);
  await browser.pressEscape();
}
