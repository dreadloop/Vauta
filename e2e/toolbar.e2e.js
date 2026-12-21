import assert from "node:assert/strict";

import { invoke } from "./journey-helpers.js";

// Measures what the toolbar and Find bar show at the current size and zoom.
// toolbar-fit.js collapses labels in one order; this checks that the result
// fits without clipping, overlap, or a partly collapsed tier.
export const TOOLBAR_FIT_REPORT = `
  const toolbar = document.querySelector("#app-toolbar");
  const rect = element => element.getBoundingClientRect();
  const leading = rect(document.querySelector(".toolbar-leading"));
  const actions = rect(document.querySelector(".toolbar-actions"));
  const strip = document.querySelector("#selection-toolbar");
  const footer = document.querySelector("body > footer");
  const tokens = (toolbar.dataset.compact || "").split(" ").filter(Boolean);
  const collapsed = label => rect(label).width <= 1;
  const tiers = {
    selection: [...strip.querySelectorAll(".button-label")],
    secondary: ["#remove-rows", "#find-action", "#tools-menu-action"].map(id => document.querySelector(id + " .button-label")),
    primary: [document.querySelector("#open-directory .button-label"), document.querySelector("#save-label")],
  };
  const findRow = [...document.querySelectorAll("#find-bar .find-row:not(.hidden) > *")].filter(node => node.offsetParent);
  return {
    width: innerWidth,
    compact: tokens,
    tiersConsistent: Object.entries(tiers).every(([tier, labels]) => labels.every(label => collapsed(label) === tokens.includes(tier))),
    unclipped: [...toolbar.querySelectorAll("button")].filter(button => button.offsetParent)
      .every(button => button.scrollWidth <= button.clientWidth + 1) && strip.scrollWidth <= strip.clientWidth + 1,
    separated: leading.right + 15.5 <= rect(strip).left && rect(strip).right + 15.5 <= actions.left,
    statusFits: footer.scrollWidth <= footer.clientWidth + 1
      && rect(document.querySelector(".footer-meta")).right <= rect(footer).right,
    findOneRow: document.querySelector("#find-bar").classList.contains("hidden")
      || findRow.every(node => Math.abs(rect(node).top + rect(node).height / 2 - (rect(findRow[0]).top + rect(findRow[0]).height / 2)) < 1),
  };
`;

export function assertToolbarFits(report, context) {
  const detail = JSON.stringify({ ...context, report });
  assert(report.tiersConsistent, `a label tier collapsed partly: ${detail}`);
  assert(report.unclipped, `a toolbar control clipped its content: ${detail}`);
  assert(report.separated, `the selection group crowded its neighbors: ${detail}`);
  assert(report.statusFits, `the status bar overflowed: ${detail}`);
  assert(report.findOneRow, `Find controls wrapped: ${detail}`);
}

async function setCssViewportWidth(browser, width) {
  let driverScale = 1;
  for (let attempt = 0; attempt < 2; attempt++) {
    await browser.setWindowRect(Math.round(width * driverScale), Math.round(720 * driverScale));
    // X11 applies a resize after the WebDriver call returns, so wait for the
    // viewport before deriving a scale from it.
    let actualWidth;
    try {
      await browser.waitUntil(async () => {
        actualWidth = await browser.executeSync("return innerWidth;");
        return Math.abs(actualWidth - width) <= 1;
      }, 2_000, "");
      return;
    } catch {
      driverScale *= width / actualWidth;
    }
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
      const leadingRect = document.querySelector(".toolbar-leading").getBoundingClientRect();
      const centerRect = document.querySelector(".toolbar-center").getBoundingClientRect();
      const actionsRect = document.querySelector(".toolbar-actions").getBoundingClientRect();
      const statusRect = document.querySelector("body > footer").getBoundingClientRect();
      const persistentIds = ["open-directory", "remove-rows", "undo-action", "redo-action", "find-action", "find-menu-action", "tools-menu-action", "save-all", "settings-action"];
      const persistent = persistentIds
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
        groupsNonOverlapping: leadingRect.right <= centerRect.left && centerRect.right <= actionsRect.left,
        commandOrder: persistentIds.map(id => document.querySelector("#" + id).getBoundingClientRect().left),
        leadingOrder: ["open-directory", "remove-rows"].map(id => document.querySelector("#" + id).getBoundingClientRect().left),
        selectionVisible: !document.querySelector("#selection-toolbar").classList.contains("hidden"),
        selectionDisabled: [...document.querySelectorAll("#selection-toolbar button")].every(button => button.disabled),
        fit: (() => { ${TOOLBAR_FIT_REPORT} })(),
      });
    }));
  `);
}

async function settleLayout(browser) {
  await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    requestAnimationFrame(() => requestAnimationFrame(done));
  `);
}

async function resetAdjustableColumnsToMinimum(browser) {
  await browser.executeSync(`
    for (const handle of document.querySelectorAll(".column-resizer")) {
      handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 71, clientX: 100 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 71, clientX: -10000 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 71, clientX: -10000 }));
    }
  `);
  await settleLayout(browser);
}

async function columnSnapshot(browser) {
  return browser.executeSync(`
    const width = column => (column === "row"
      ? document.querySelector("th.row-number")
      : document.querySelector('th[data-column="' + column + '"]'))
      .getBoundingClientRect().width;
    const grid = document.querySelector("#grid-wrap");
    const table = document.querySelector("#track-grid");
    const coverCell = table.querySelector('td.cell[data-key="coverPath"]');
    const cover = coverCell.firstElementChild;
    const cellRect = coverCell.getBoundingClientRect();
    const coverRect = cover.getBoundingClientRect();
    const borderRight = parseFloat(getComputedStyle(coverCell).borderRightWidth);
    const artLabel = table.querySelector('th[data-column="cover_path"] .column-sort-label');
    return {
      widths: Object.fromEntries(["row", "cover_path", "title", "artist", "album", "filename"].map(column => [column, width(column)])),
      tableWidth: table.getBoundingClientRect().width,
      viewportWidth: grid.clientWidth,
      windowWidth: innerWidth,
      scrollWidth: grid.scrollWidth,
      handles: [...document.querySelectorAll(".column-resizer")].map(handle => handle.dataset.column),
      albumHandleRight: document.querySelector('.column-resizer[data-column="album"]').getBoundingClientRect().right,
      stored: JSON.parse(localStorage.getItem("vauta-column-widths") || "{}"),
      artwork: {
        width: coverRect.width,
        height: coverRect.height,
        rowHeight: cellRect.height,
        insets: [coverRect.left - cellRect.left, cellRect.right - borderRight - coverRect.right,
          coverRect.top - cellRect.top, cellRect.bottom - coverRect.bottom],
        headerFits: artLabel.scrollWidth <= artLabel.clientWidth,
      },
    };
  `);
}

export async function runResponsiveToolbar(browser) {
  await browser.waitForText("#track-count", "1 track");
  // Several measured widths are below the window's minimum, which GTK enforces
  // for WebDriver resizes.
  const liftMinimumSize = process.platform === "linux";
  if (liftMinimumSize) await invoke(browser, "set_e2e_minimum_size", { enforced: false });
  const originalStoredWidths = await browser.executeSync(`return localStorage.getItem("vauta-column-widths");`);
  const snapshots = [];
  for (const width of [1400, 1300, 1240, 1180, 1120, 1040, 960, 880, 800, 760]) {
    snapshots.push(await toolbarSnapshot(browser, width));
  }

  for (const snapshot of snapshots) {
    assert.equal(snapshot.height, 48, `toolbar height changed at ${snapshot.width}px`);
    assert(snapshot.persistentVisible, `a primary action left the toolbar at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.withinViewport, `toolbar buttons left the viewport at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.statusBarInside, `status bar left the window at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.groupsNonOverlapping, `toolbar groups overlapped at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.commandOrder.every((left, index, order) => index === 0 || left >= order[index - 1]), `toolbar commands changed order at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.leadingOrder[0] < snapshot.leadingOrder[1], `Remove did not follow Open at ${snapshot.width}px: ${JSON.stringify(snapshot)}`);
    assert(snapshot.selectionVisible, `selection tools disappeared without a selection at ${snapshot.width}px`);
    assert(snapshot.selectionDisabled, `a selection action was enabled without a selection at ${snapshot.width}px`);
    assertToolbarFits(snapshot.fit, { width: snapshot.width });
  }

  // Labels collapse in one order as the window narrows and never return early.
  const ladder = ["", "selection", "selection secondary", "selection secondary primary"];
  const levels = snapshots.map(snapshot => ladder.indexOf(snapshot.fit.compact.join(" ")));
  assert(levels.every((level, index) => level >= 0 && (index === 0 || level >= levels[index - 1])), `labels collapsed out of order: ${JSON.stringify(snapshots.map(snapshot => [snapshot.width, snapshot.fit.compact]))}`);
  assert.deepEqual(snapshots.find(snapshot => snapshot.width === 1240)?.fit.compact, []);
  // Open and Save all keep their labels at the narrowest width measured here.
  // Where the other labels collapse depends on font metrics, so only macOS,
  // whose system font is fixed, pins the exact tiers.
  if (process.platform === "darwin") assert.deepEqual(snapshots.at(-1).fit.compact, ["selection", "secondary"]);
  else assert(!snapshots.at(-1).fit.compact.includes("primary"), `Open or Save all lost its label: ${JSON.stringify(snapshots.at(-1).fit.compact)}`);

  const emptySelectionRect = await browser.executeSync(`return document.querySelector("#selection-toolbar").getBoundingClientRect().toJSON();`);
  const emptySelectionLabels = await browser.executeSync(`return document.querySelector("#app-toolbar").dataset.compact;`);
  await browser.click('tbody td.cell[data-key="title"]');
  const selectionLayout = await browser.executeSync(`
    const toolbar = document.querySelector("#app-toolbar").getBoundingClientRect();
    const selection = document.querySelector("#selection-toolbar");
    const selectionRect = selection.getBoundingClientRect();
    const actions = [...selection.querySelectorAll("button")];
    const remove = document.querySelector("#remove-rows");
    return {
      findVisible: getComputedStyle(document.querySelector("#find-action")).display !== "none",
      selectionVisible: !selection.classList.contains("hidden"),
      count: document.querySelector("#selection-count").textContent,
      stripInside: selectionRect.left >= toolbar.left && selectionRect.right <= toolbar.right
        && selectionRect.top >= toolbar.top && selectionRect.bottom <= toolbar.bottom,
      actionsInside: actions.every(action => {
        const rect = action.getBoundingClientRect();
        return rect.left >= selectionRect.left && rect.right <= selectionRect.right
          && rect.top >= selectionRect.top && rect.bottom <= selectionRect.bottom;
      }),
      enabled: Object.fromEntries(actions.map(action => [action.id, !action.disabled])),
      removeEnabled: !remove.disabled,
      removeOutsideSelection: !selection.contains(remove),
      selectionRect: selectionRect.toJSON(),
      countInStatusBar: !!document.querySelector("#selection-count").closest("body > footer"),
      countShown: !document.querySelector("#selection-count").classList.contains("hidden"),
      labels: document.querySelector("#app-toolbar").dataset.compact,
    };
  `);
  assert.equal(selectionLayout.countInStatusBar, true);
  assert.equal(selectionLayout.countShown, true);
  assert.equal(selectionLayout.labels, emptySelectionLabels, "selecting cells changed toolbar labels");
  for (const edge of ["left", "width"]) {
    assert(Math.abs(selectionLayout.selectionRect[edge] - emptySelectionRect[edge]) < 0.5, `the selection group moved when cells were selected: ${JSON.stringify({ emptySelectionRect, selectionLayout })}`);
  }
  assert.equal(selectionLayout.findVisible, true);
  assert.equal(selectionLayout.selectionVisible, true);
  assert.equal(selectionLayout.count, "1 cell selected");
  assert(selectionLayout.stripInside, `selection actions left the primary toolbar: ${JSON.stringify(selectionLayout)}`);
  assert(selectionLayout.actionsInside, `selection actions overflowed: ${JSON.stringify(selectionLayout)}`);
  assert.equal(selectionLayout.enabled["copy-selected"], true);
  assert.equal(selectionLayout.enabled["clear-tag"], true);
  assert.equal(selectionLayout.removeEnabled, true);
  assert.equal(selectionLayout.removeOutsideSelection, true);
  await browser.click("#clear-selection-action");
  const clearedSelection = await browser.executeSync(`return {
    visible: !document.querySelector("#selection-toolbar").classList.contains("hidden"),
    count: document.querySelector("#selection-count").textContent,
    countHidden: document.querySelector("#selection-count").classList.contains("hidden"),
    disabled: [...document.querySelectorAll("#selection-toolbar button")].every(button => button.disabled),
  };`);
  assert.equal(clearedSelection.visible, true);
  assert.equal(clearedSelection.count, "");
  assert.equal(clearedSelection.countHidden, true);
  assert.equal(clearedSelection.disabled, true);

  // Settings hangs under its button with the same gap and right edge as Tools.
  await browser.click("#tools-menu-action");
  const toolsGap = await browser.executeSync(`
    const button = document.querySelector("#tools-menu-action").getBoundingClientRect();
    const menu = document.querySelector("#tools-menu").getBoundingClientRect();
    return { top: menu.top - button.bottom, right: button.right - menu.right };
  `);
  await browser.pressEscape();
  await browser.click("#settings-action");
  const settingsGap = await browser.executeSync(`
    const button = document.querySelector("#settings-action").getBoundingClientRect();
    const panel = document.querySelector("#settings-panel").getBoundingClientRect();
    return { top: panel.top - button.bottom, right: button.right - panel.right };
  `);
  for (const edge of ["top", "right"]) {
    assert(Math.abs(settingsGap[edge] - toolsGap[edge]) < 0.5, `Settings is not anchored like Tools: ${JSON.stringify({ toolsGap, settingsGap })}`);
  }
  await browser.waitUntil(
    async () => await browser.executeSync(`return document.activeElement?.id === "settings-panel";`),
    2_000,
    "Expected the Settings panel to receive focus when it opened",
  );
  const initialSettings = await browser.executeSync(`
    const panel = document.querySelector("#settings-panel");
    const rect = panel.getBoundingClientRect();
    return {
      expanded: document.querySelector("#settings-action").getAttribute("aria-expanded"),
      hidden: panel.classList.contains("hidden"),
      focused: document.activeElement?.id,
      ring: getComputedStyle(panel).outlineStyle,
      theme: document.querySelector("#dark-mode input:checked")?.value,
      stored: localStorage.getItem("vauta-theme"),
      legacyStored: localStorage.getItem("vauta-dark-mode"),
      withinViewport: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
    };
  `);
  assert.equal(initialSettings.expanded, "true");
  assert.equal(initialSettings.hidden, false);
  assert.equal(initialSettings.focused, "settings-panel");
  assert.equal(initialSettings.ring, "none", "opening Settings draws no focus ring");
  assert(initialSettings.withinViewport, "settings panel left the minimum-size viewport");

  async function chooseTheme(theme) {
    await browser.executeSync(`
      const input = [...document.querySelectorAll("#dark-mode input")].find(r => r.value === arguments[0]);
      input.checked = true;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    `, [theme]);
    await browser.executeAsync(`
      const done = arguments[arguments.length - 1];
      requestAnimationFrame(() => requestAnimationFrame(done));
    `);
    return browser.executeSync(`return {
      value: document.querySelector("#dark-mode input:checked")?.value,
      dark: document.documentElement.classList.contains("dark"),
      systemDark: matchMedia("(prefers-color-scheme: dark)").matches,
      stored: localStorage.getItem("vauta-theme"),
      legacyStored: localStorage.getItem("vauta-dark-mode"),
      panelHidden: document.querySelector("#settings-panel").classList.contains("hidden"),
      expanded: document.querySelector("#settings-action").getAttribute("aria-expanded"),
    };`);
  }

  const lightTheme = await chooseTheme("light");
  assert.equal(lightTheme.value, "light");
  assert.equal(lightTheme.dark, false);
  assert.equal(lightTheme.stored, "light");
  assert.equal(lightTheme.legacyStored, null);
  assert.equal(lightTheme.panelHidden, false);
  assert.equal(lightTheme.expanded, "true");

  const darkTheme = await chooseTheme("dark");
  assert.equal(darkTheme.value, "dark");
  assert.equal(darkTheme.dark, true);
  assert.equal(darkTheme.stored, "dark");

  const autoTheme = await chooseTheme("auto");
  assert.equal(autoTheme.value, "auto");
  assert.equal(autoTheme.dark, autoTheme.systemDark);
  assert.equal(autoTheme.stored, "auto");

  await chooseTheme(initialSettings.theme);
  await browser.executeSync(`
    if (arguments[0] === null) localStorage.removeItem("vauta-theme");
    else localStorage.setItem("vauta-theme", arguments[0]);
    if (arguments[1] === null) localStorage.removeItem("vauta-dark-mode");
    else localStorage.setItem("vauta-dark-mode", arguments[1]);
  `, [initialSettings.stored, initialSettings.legacyStored]);
  await browser.pressEscape();
  const dismissedSettings = await browser.executeSync(`return {
    hidden: document.querySelector("#settings-panel").classList.contains("hidden"),
    expanded: document.querySelector("#settings-action").getAttribute("aria-expanded"),
    focused: document.activeElement?.id,
    theme: document.querySelector("#dark-mode input:checked")?.value,
    stored: localStorage.getItem("vauta-theme"),
    legacyStored: localStorage.getItem("vauta-dark-mode"),
  };`);
  assert.equal(dismissedSettings.hidden, true);
  assert.equal(dismissedSettings.expanded, "false");
  assert.equal(dismissedSettings.focused, "settings-action");
  assert.equal(dismissedSettings.theme, initialSettings.theme);
  assert.equal(dismissedSettings.stored, initialSettings.stored);
  assert.equal(dismissedSettings.legacyStored, initialSettings.legacyStored);

  await browser.click('tbody td.cell[data-key="title"]');
  await browser.pressShortcut("f", { shift: true });
  const findLayout = await browser.executeSync(`
    const firstRow = document.querySelector("#find-bar .find-row");
    const find = document.querySelector("#find-query").getBoundingClientRect();
    const replace = document.querySelector("#replace-query").getBoundingClientRect();
    const content = document.querySelector(".find-content").getBoundingClientRect();
    const findBarElement = document.querySelector("#find-bar");
    const findBar = findBarElement.getBoundingClientRect();
    const close = document.querySelector("#close-find").getBoundingClientRect();
    const selection = document.querySelector("#selection-toolbar");
    const selectionRect = selection.getBoundingClientRect();
    const toolbar = document.querySelector("#app-toolbar").getBoundingClientRect();
    const grid = document.querySelector("main").getBoundingClientRect();
    return {
      controlsInViewport: [...firstRow.children].every(control => {
        const rect = control.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth;
      }),
      closeRightInset: findBar.right - close.right,
      expectedRightInset: parseFloat(getComputedStyle(findBarElement).paddingRight),
      closeTop: close.top,
      controlsTop: firstRow.getBoundingClientRect().top,
      closeGap: close.left - content.right,
      findLeft: find.left,
      findWidth: find.width,
      replaceLeft: replace.left,
      replaceWidth: replace.width,
      contentCenter: content.left + (content.width / 2),
      contentLeft: content.left,
      countLane: findBar.left + parseFloat(getComputedStyle(document.querySelector("#find-bar")).paddingLeft)
        + parseFloat(getComputedStyle(document.querySelector("#find-bar")).getPropertyValue("--find-count-room")),
      viewportCenter: innerWidth / 2,
      viewportWidth: innerWidth,
      selectionVisible: !selection.classList.contains("hidden"),
      selectionInToolbar: selectionRect.top >= toolbar.top && selectionRect.bottom <= toolbar.bottom,
      findAboveGrid: findBar.top >= toolbar.bottom && findBar.bottom <= grid.top,
    };
  `);
  assert(findLayout.controlsInViewport, "Find controls overflowed at the minimum window width");
  assert(Math.abs(findLayout.closeRightInset - findLayout.expectedRightInset) < 1, JSON.stringify(findLayout));
  assert(Math.abs(findLayout.closeTop - findLayout.controlsTop) < 1, JSON.stringify(findLayout));
  assert(findLayout.closeGap >= 12, "Close must stay separate from the Find controls");
  assert(Math.abs(findLayout.findWidth - Math.min(336, Math.max(138, findLayout.viewportWidth * 0.276 - (findLayout.viewportWidth <= 820 ? 60 : 80)))) < 1);
  assert(Math.abs(findLayout.findLeft - findLayout.replaceLeft) < 1);
  assert(Math.abs(findLayout.findWidth - findLayout.replaceWidth) < 1);
  // Find stays centered unless that would leave too little room for its result count.
  const centeredLeft = findLayout.contentLeft - (findLayout.contentCenter - findLayout.viewportCenter);
  // Below the native minimum width, the count follows the field and Find is centered.
  const expectedLeft = findLayout.viewportWidth >= 760 ? Math.max(centeredLeft, findLayout.countLane) : centeredLeft;
  assert(Math.abs(findLayout.contentLeft - expectedLeft) < 1, JSON.stringify(findLayout));
  assert.equal(findLayout.selectionVisible, true, "Find hid the current selection actions");
  assert.equal(findLayout.selectionInToolbar, true, "selection actions left the primary toolbar");
  assert.equal(findLayout.findAboveGrid, true, "Find did not open between the toolbar and grid");
  await browser.pressEscape();
  assert.equal(await browser.executeSync(`return document.querySelector("#selection-toolbar").classList.contains("hidden");`), false);
  await browser.click("#clear-selection-action");

  await setCssViewportWidth(browser, 1240);
  await resetAdjustableColumnsToMinimum(browser);
  const wideColumns = await columnSnapshot(browser);
  assert.deepEqual(wideColumns.handles, ["row", "title", "artist", "album"]);
  assert.equal(wideColumns.widths.cover_path, 45);
  assert.deepEqual(wideColumns.artwork, {
    width: 24, height: 24, rowHeight: 32, insets: [10, 10, 4, 4], headerFits: true,
  }, "artwork sits centered with room on every side without clipping its header");
  assert.equal(wideColumns.widths.filename, wideColumns.viewportWidth - 407);
  assert.equal(wideColumns.tableWidth, wideColumns.viewportWidth);
  assert(wideColumns.albumHandleRight < wideColumns.windowWidth, "Album's resize handle should remain inside the window edge");

  await browser.executeSync(`
    const handle = document.querySelector('.column-resizer[data-column="title"]');
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
    handle.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight", shiftKey: true }));
  `);
  await settleLayout(browser);
  const keyboardColumns = await columnSnapshot(browser);
  assert.equal(keyboardColumns.widths.title, wideColumns.widths.title + 11);
  assert.equal(keyboardColumns.widths.filename, wideColumns.widths.filename - 11);
  for (const column of ["row", "cover_path", "artist", "album"]) {
    assert.equal(keyboardColumns.widths[column], wideColumns.widths[column]);
  }
  assert.deepEqual(
    Object.fromEntries(["album", "artist", "row", "title"].map(column => [column, keyboardColumns.stored[column]])),
    { album: keyboardColumns.widths.album, artist: keyboardColumns.widths.artist, row: keyboardColumns.widths.row, title: keyboardColumns.widths.title },
  );

  // Double-clicking a column edge fits the column to its content. The press and
  // release events come first, as from a real double-click, and must not leave a
  // drag behind. Enter on a focused edge does the same.
  const fitTitle = async how => {
    await browser.executeSync(`
      const handle = document.querySelector('.column-resizer[data-column="title"]');
      if (arguments[0] === "pointer") {
        const rect = handle.getBoundingClientRect();
        const at = { bubbles: true, button: 0, pointerId: 73, clientX: rect.left + 2, clientY: rect.top + 4 };
        for (let press = 0; press < 2; press++) {
          handle.dispatchEvent(new PointerEvent("pointerdown", at));
          window.dispatchEvent(new PointerEvent("pointerup", at));
        }
        handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail: 2, clientX: at.clientX, clientY: at.clientY }));
      } else {
        handle.focus();
        handle.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
      }
    `, [how]);
    await settleLayout(browser);
    return browser.executeSync(`
      const cell = document.querySelector('#track-grid tbody tr[data-row] td.cell[data-key="title"]');
      const label = document.querySelector('th[data-column="title"] .column-sort-label');
      const header = label.closest("th");
      return {
        width: Math.round(header.getBoundingClientRect().width),
        cellFits: cell.scrollWidth <= cell.clientWidth,
        headerFits: label.scrollWidth <= label.clientWidth,
        dragging: document.querySelector(".column-resizer.dragging") !== null,
        stored: JSON.parse(localStorage.getItem("vauta-column-widths") || "{}").title,
      };
    `);
  };
  await browser.executeSync(`
    const handle = document.querySelector('.column-resizer[data-column="title"]');
    handle.focus();
    for (let step = 0; step < 20; step++) handle.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
  `);
  await settleLayout(browser);
  const fitted = await fitTitle("pointer");
  assert(fitted.width < keyboardColumns.widths.title + 200, `fitting must shrink a wide column to its content: ${JSON.stringify(fitted)}`);
  assert(fitted.width >= 110, "fitting respects the column minimum");
  assert.equal(fitted.cellFits, true, "the fitted column shows its value without an ellipsis");
  assert.equal(fitted.headerFits, true, "the fitted column keeps its header label");
  assert.equal(fitted.dragging, false);
  assert.equal(fitted.stored, fitted.width, "the fitted width is saved");
  assert.deepEqual(await fitTitle("keyboard"), fitted, "Enter on a focused edge fits the same way");

  await setCssViewportWidth(browser, 760);
  await resetAdjustableColumnsToMinimum(browser);
  const narrowColumns = await columnSnapshot(browser);
  assert.equal(narrowColumns.widths.filename, narrowColumns.viewportWidth - 407);
  assert.equal(narrowColumns.tableWidth, narrowColumns.viewportWidth);

  await browser.executeSync(`
    const handle = document.querySelector('.column-resizer[data-column="album"]');
    handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 72, clientX: 100 }));
    window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 72, clientX: 500 }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 72, clientX: 500 }));
  `);
  await settleLayout(browser);
  const overflowColumns = await columnSnapshot(browser);
  assert.equal(overflowColumns.widths.album, narrowColumns.widths.album + 400);
  assert.equal(overflowColumns.widths.filename, 110);
  for (const column of ["row", "cover_path", "title", "artist"]) {
    assert.equal(overflowColumns.widths[column], narrowColumns.widths[column]);
  }
  assert(overflowColumns.scrollWidth > overflowColumns.viewportWidth, "the grid should scroll after Filename reaches its minimum");

  await browser.executeSync(`
    if (arguments[0] === null) localStorage.removeItem("vauta-column-widths");
    else localStorage.setItem("vauta-column-widths", arguments[0]);
  `, [originalStoredWidths]);
  if (liftMinimumSize) await invoke(browser, "set_e2e_minimum_size", { enforced: true });
}
