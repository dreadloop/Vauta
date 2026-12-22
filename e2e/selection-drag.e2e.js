import assert from "node:assert/strict";

const dragAutoScrollScript = `
  const done = arguments[arguments.length - 1];
  (async () => {
    try {
      const grid = document.querySelector("#grid-wrap");
      const table = document.querySelector("#track-grid");
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const totalRows = Number(table.getAttribute("aria-rowcount")) - 1;
      const startCell = document.querySelector('tbody tr[data-row="0"] td.cell[data-key="title"]');
      if (!startCell) throw new Error("row 0 was not rendered");
      const startRect = startCell.getBoundingClientRect();
      const gridRect = grid.getBoundingClientRect();
      const pointerX = startRect.left + (startRect.width / 2);
      const startY = startRect.top + (startRect.height / 2);
      // Keep synthetic IDs separate from the real mouse, whose hover events can
      // otherwise end the simulated drag while virtualization updates the DOM.
      const dispatch = (target, type, buttons, clientY) => {
        target.dispatchEvent(new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1001,
          pointerType: "mouse",
          button: buttons === 1 ? 0 : -1,
          buttons,
          clientX: pointerX,
          clientY,
        }));
      };
      dispatch(startCell, "pointerdown", 1, startY);
      await frame();
      const belowY = grid.getBoundingClientRect().bottom + 120;
      for (let step = 1; step <= 10; step += 1) {
        dispatch(window, "pointermove", 1, startY + (belowY - startY) * (step / 10));
        await frame();
      }
      let lastScrollTop = grid.scrollTop;
      let idleFrames = 0;
      let frames = 0;
      const maxScrollTop = grid.scrollHeight - grid.clientHeight;
      while (frames++ < 900 && idleFrames < 8 && grid.scrollTop < maxScrollTop) {
        dispatch(window, "pointermove", 1, belowY);
        await frame();
        if (grid.scrollTop === lastScrollTop) idleFrames += 1;
        else { idleFrames = 0; lastScrollTop = grid.scrollTop; }
      }
      dispatch(window, "pointerup", 0, belowY);
      await frame();
      await frame();
      const headerBottom = table.tHead.rows[0].cells[0].getBoundingClientRect().bottom;
      const afterRect = grid.getBoundingClientRect();
      const probeXCell = document.querySelector('tbody td.cell[data-key="title"]');
      const probeX = probeXCell
        ? probeXCell.getBoundingClientRect().left + (probeXCell.getBoundingClientRect().width / 2)
        : afterRect.left + 100;
      const probes = [];
      for (const probeY of [headerBottom + 30, (headerBottom + afterRect.bottom) / 2, afterRect.bottom - 30]) {
        const cell = document.elementFromPoint(probeX, probeY)?.closest("td.cell");
        const row = cell ? Number(cell.closest("tr").dataset.row) : -1;
        const expected = Math.max(0, Math.min(totalRows - 1, Math.floor((grid.scrollTop + probeY - headerBottom) / 32)));
        const cellRect = cell?.getBoundingClientRect();
        probes.push({
          probeY,
          row,
          expected,
          cellTop: cellRect?.top,
          cellBottom: cellRect?.bottom,
          aligned: cell !== null && row === expected,
        });
      }
      const selectedCells = [...document.querySelectorAll("td.cell.selected")];
      const selectedRows = selectedCells.map(cell => Number(cell.closest("tr").dataset.row));
      const bottomRowRendered = document.querySelector('tbody tr[data-row="' + (totalRows - 1) + '"]');
      const dragResult = {
        totalRows,
        focused: document.hasFocus(),
        viewport: { width: innerWidth, height: innerHeight },
        scrolled: grid.scrollTop > 0,
        scrollTop: grid.scrollTop,
        maxScrollTop,
        reachedBottom: grid.scrollTop >= maxScrollTop - 1,
        selectionCount: document.querySelector("#selection-count").textContent,
        selectedCellsRendered: selectedCells.length,
        maxSelectedRow: selectedRows.length ? Math.max(...selectedRows) : -1,
        lastRowSelected: bottomRowRendered !== null
          && [...bottomRowRendered.querySelectorAll("td.cell")].some(cell => cell.classList.contains("selected")),
        probes,
      };
      const lastCell = bottomRowRendered ? bottomRowRendered.querySelector('td.cell[data-key="title"]') : null;
      if (!lastCell) { done({ ...dragResult, click: null }); return; }
      const clickRect = lastCell.getBoundingClientRect();
      const clickX = clickRect.left + (clickRect.width / 2);
      const clickY = clickRect.top + (clickRect.height / 2);
      lastCell.dispatchEvent(new PointerEvent("pointerdown", {
        bubbles: true, cancelable: true, pointerId: 1002, pointerType: "mouse", button: 0, buttons: 1, clientX: clickX, clientY: clickY,
      }));
      window.dispatchEvent(new PointerEvent("pointerup", {
        bubbles: true, cancelable: true, pointerId: 1002, pointerType: "mouse", button: 0, buttons: 0, clientX: clickX, clientY: clickY,
      }));
      await frame();
      const clickedCell = document.querySelector("td.cell.selected");
      dragResult.click = clickedCell ? {
        row: Number(clickedCell.closest("tr").dataset.row),
        key: clickedCell.dataset.key,
        count: document.querySelector("#selection-count").textContent,
      } : null;
      done(dragResult);
    } catch (error) {
      done({ error: String(error && (error.name + ": " + error.message) || error) });
    }
  })();
`;

export async function runSelectionDrag(browser) {
  await browser.waitForText("#track-count", "40 tracks");
  await browser.waitForElement('tbody tr[data-row="0"] td.cell[data-key="title"]');
  await browser.executeSync('document.querySelector("#grid-wrap").scrollTop = 0;');
  await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    requestAnimationFrame(() => requestAnimationFrame(done));
  `);

  const drag = await browser.executeAsync(dragAutoScrollScript);
  assert.equal(drag.error, undefined, drag.error ?? "drag script failed");
  assert.equal(drag.totalRows, 40);
  assert.equal(drag.scrolled, true, `dragging past the grid bottom should auto-scroll: ${JSON.stringify(drag)}`);
  assert.equal(
    drag.reachedBottom,
    true,
    `auto-scroll should reach the bottom: ${JSON.stringify(drag)}`,
  );
  assert.equal(drag.selectionCount, "40 cells selected", "drag auto-scroll should select the full column range");
  assert(drag.selectedCellsRendered >= 2, `expected a multi-row selection, saw ${drag.selectedCellsRendered} rendered cells`);
  assert.equal(drag.maxSelectedRow, 39, "the selection should extend to the last track");
  assert.equal(drag.lastRowSelected, true, "the last track should be selected after the auto-scrolled drag");

  for (const probe of drag.probes) {
    assert.equal(
      probe.aligned,
      true,
      `DOM row did not match the scrollTop-derived row; ${JSON.stringify({ probe, scrollTop: drag.scrollTop, maxScrollTop: drag.maxScrollTop })}`,
    );
  }

  assert(drag.click, "clicking a cell after the auto-scrolled drag did not resolve to a cell");
  assert.equal(drag.click.row, 39, "click after the drag should land on the last row");
  assert.equal(drag.click.key, "title");
  assert.equal(drag.click.count, "1 cell selected", "click after the drag should select exactly one cell");

  const keyboard = await browser.executeSync(`
    const grid = document.querySelector("#grid-wrap");
    const press = (key, shiftKey = false) => grid.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, cancelable: true, key, shiftKey,
    }));
    press("ArrowRight", true);
    const extended = [...document.querySelectorAll("td.cell.selected")].map(cell => ({
      key: cell.dataset.key,
      selected: cell.getAttribute("aria-selected"),
    }));
    press("Tab", true);
    const reverseGrid = document.querySelector("td.cell.selected")?.dataset.key;
    press("Enter");
    const input = document.querySelector("td.cell input");
    input?.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, cancelable: true, key: "Tab", shiftKey: true,
    }));
    const reverseEdit = document.querySelector("td.cell.selected")?.dataset.key;
    press("Tab");
    const forwardGrid = document.querySelector("td.cell.selected")?.dataset.key;
    return { extended, reverseGrid, reverseEdit, forwardGrid };
  `);
  assert.deepEqual(keyboard.extended, [
    { key: "title", selected: "true" },
    { key: "artist", selected: "true" },
  ]);
  assert.equal(keyboard.reverseGrid, "title", "Shift+Tab should move backward in the grid");
  assert.equal(keyboard.reverseEdit, "coverPath", "Shift+Tab should move backward after committing an edit");
  assert.equal(keyboard.forwardGrid, "title", "Tab should move forward in the grid");
  // Home, End, and the page keys move the selection with the viewport.
  const active = () => browser.executeSync(`
    const cells = [...document.querySelectorAll("td.cell.selected")];
    const grid = document.querySelector("#grid-wrap").getBoundingClientRect();
    const last = cells.at(-1)?.getBoundingClientRect();
    return {
      row: Number(cells[0]?.closest("tr").dataset.row), key: cells[0]?.dataset.key,
      count: document.querySelector("#selection-count").textContent,
      visible: Boolean(last) && last.top >= grid.top && last.bottom <= grid.bottom,
    };
  `);
  assert.equal(await browser.executeSync('return document.querySelector("#track-grid thead th").getBoundingClientRect().height'), 32,
    "the header must measure what main.js subtracts when it scrolls a row into view");
  // The WebDriver plugin has no codes for these keys.
  const pressKey = (key, { shift = false, control = false } = {}) => browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    document.querySelector("#grid-wrap").dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, cancelable: true, key: arguments[0], shiftKey: arguments[1], ctrlKey: arguments[2],
    }));
    requestAnimationFrame(() => requestAnimationFrame(() => done()));
  `, [key, shift, control]);
  // The edit above returned focus to the grid, and WebKit then reveals the grid's
  // focus once on a timer. A scroll made before that runs would be overridden.
  await new Promise(resolve => setTimeout(resolve, 300));
  await pressKey("Home", { control: true });
  assert.deepEqual(await active(), { row: 0, key: "coverPath", count: "1 cell selected", visible: true });
  await pressKey("End");
  assert.deepEqual(await active(), { row: 0, key: "filename", count: "1 cell selected", visible: true });
  await pressKey("PageDown");
  const paged = await active();
  assert(paged.row > 1 && paged.row < 39, `Page Down should move by one page: ${JSON.stringify(paged)}`);
  assert.equal(paged.visible, true);
  await pressKey("PageUp");
  assert.equal((await active()).row, 0);
  await pressKey("ArrowDown", { control: true });
  assert.deepEqual(await active(), { row: 39, key: "filename", count: "1 cell selected", visible: true });
  await pressKey("ArrowUp", { control: true, shift: true });
  assert.equal((await active()).count, "40 cells selected", "Shift extends the selection to the edge");
  await pressKey("End");
  const selectionSnapshot = () => browser.executeSync(`
    return {
      count: document.querySelector("#selection-count").textContent,
      highlighted: document.querySelectorAll("td.cell.selected").length,
      accessible: document.querySelectorAll('td.cell[aria-selected="true"]').length,
      clearDisabled: document.querySelector("#clear-selection-action").disabled,
    };
  `);
  await browser.pressEnter();
  const editingInput = await browser.waitForElement("td.cell input");
  await browser.sendKeys(editingInput, "Cancelled text");
  await browser.pressEscape();
  assert.equal((await selectionSnapshot()).count, "1 cell selected", "cancelling an edit preserves selection");
  assert.equal(await browser.executeSync('return !!document.querySelector("td.cell input");'), false);
  await browser.pressEscape();
  assert.deepEqual(await selectionSnapshot(), { count: "", highlighted: 0, accessible: 0, clearDisabled: true });

  const entry = await browser.executeSync(`
    const grid = document.querySelector("#grid-wrap");
    grid.focus();
    grid.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowDown" }));
    return {
      selected: [...document.querySelectorAll("td.cell.selected")].map(cell => cell.dataset.row + ":" + cell.dataset.key),
      cellTabIndexes: [...new Set([...document.querySelectorAll("td.cell")].map(cell => cell.tabIndex))],
    };
  `);
  assert.deepEqual(entry.cellTabIndexes, [-1], "cells must not be tab stops");
  assert.equal(entry.selected.length, 1, "the first Arrow key selects one cell when nothing is selected");
  await browser.pressEscape();
  assert.equal((await selectionSnapshot()).count, "", "Escape clears the keyboard-entry selection");

  await browser.pressShortcut("a");
  await browser.waitForText("#selection-count", "200 cells selected");
  await browser.click("#find-action");
  assert.equal(await browser.attribute("#find-action", "aria-expanded"), "true");
  await browser.pressEscape();
  assert.equal((await selectionSnapshot()).count, "200 cells selected", "closing Find preserves selection");
  await browser.executeSync('document.querySelector("#find-action").focus();');
  await browser.pressEscape();
  assert.equal((await selectionSnapshot()).count, "", "Escape clears selection with toolbar focus");

  const cancelledDrag = await browser.executeAsync(`
    const done = arguments[arguments.length - 1];
    const cell = document.querySelector('tbody tr[data-row="39"] td.cell[data-key="artist"]');
    const rect = cell.getBoundingClientRect();
    const dispatch = (target, type, buttons, y) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1100, pointerType: "mouse", button: 0, buttons,
      clientX: rect.left + 10, clientY: y,
    }));
    dispatch(cell, "pointerdown", 1, rect.top + 10);
    dispatch(window, "pointermove", 1, rect.top - 100);
    document.querySelector("#grid-wrap").dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, cancelable: true, key: "Escape",
    }));
    dispatch(window, "pointermove", 1, rect.top - 150);
    dispatch(window, "pointerup", 0, rect.top - 150);
    // Observe selection after the next rendering opportunity.
    requestAnimationFrame(() => requestAnimationFrame(() => done({
      count: document.querySelector("#selection-count").textContent,
      selected: document.querySelectorAll('td.cell.selected, td.cell[aria-selected="true"]').length,
    })));
  `);
  assert.deepEqual(cancelledDrag, { count: "", selected: 0 });

}
