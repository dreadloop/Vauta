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
    let previousSignature = "";
    let stableFrames = 0;
    const captureWhenSettled = () => {
      const toolbar = document.querySelector("#app-toolbar");
      const targets = [...toolbar.querySelectorAll("[data-toolbar-priority]")]
        .sort((left, right) => Number(left.dataset.toolbarPriority) - Number(right.dataset.toolbarPriority));
      const collapsedState = target => target.classList.contains("toolbar-item-hidden") || target.classList.contains("toolbar-item-compact");
      const signature = innerWidth + ":" + targets.map(target => Number(collapsedState(target))).join("");
      stableFrames = signature === previousSignature ? stableFrames + 1 : 0;
      previousSignature = signature;
      if (stableFrames < 3) {
        requestAnimationFrame(captureWhenSettled);
        return;
      }
      const toolbarRect = toolbar.getBoundingClientRect();
      const buttons = [...toolbar.querySelectorAll(".toolbar-actions button")];
      const priorities = [...new Set(targets.map(target => Number(target.dataset.toolbarPriority)))];
      const groups = priorities.map(priority => targets.filter(target => Number(target.dataset.toolbarPriority) === priority));
      const collapsed = priorities.filter((priority, index) => groups[index].every(collapsedState));
      const partial = priorities.filter((priority, index) => {
        const states = groups[index].map(collapsedState);
        return states.some(Boolean) && !states.every(Boolean);
      });
      const glyphCenterY = Object.fromEntries(["revert-selected", "clean-list"].map(id => {
        const box = document.querySelector("#" + id + " svg").getBBox();
        return [id, box.y + box.height / 2];
      }));
      done({
        width: innerWidth,
        collapsed,
        partial,
        glyphCenterY,
        oneRow: buttons.every(button => {
          const rect = button.getBoundingClientRect();
          return rect.top >= toolbarRect.top && rect.bottom <= toolbarRect.bottom;
        }),
        withinToolbar: buttons.every(button => {
          const rect = button.getBoundingClientRect();
          return rect.left >= toolbarRect.left && rect.right <= toolbarRect.right;
        }),
      brandNameHidden: document.querySelector(".brand-name").classList.contains("toolbar-item-hidden"),
      brandIconHidden: document.querySelector(".brand img").classList.contains("toolbar-item-hidden"),
      brandIconInToolbar: (() => {
        const rect = document.querySelector(".brand img").getBoundingClientRect();
        return rect.left >= toolbarRect.left && rect.right <= toolbarRect.right;
      })(),
        cleanListCompact: document.querySelector("#clean-list").classList.contains("toolbar-item-compact"),
        toolsCompact: document.querySelector(".tools-toolbar").classList.contains("toolbar-item-compact")
      });
    };
    requestAnimationFrame(captureWhenSettled);
  `);
}

export async function runResponsiveToolbar(browser) {
  await browser.waitForText("#track-count", "1 track");
  const snapshots = [];
  for (const width of [1400, 1300, 1240, 1180, 1120, 1040, 960, 880, 800, 760]) {
    snapshots.push(await toolbarSnapshot(browser, width));
  }

  for (const snapshot of snapshots) {
    assert(snapshot.oneRow, `toolbar buttons left their row at ${snapshot.width}px`);
    assert(snapshot.withinToolbar, `toolbar buttons overflowed at ${snapshot.width}px`);
    assert(snapshot.brandIconInToolbar, `brand icon left the toolbar at ${snapshot.width}px`);
    assert.equal(snapshot.brandIconHidden, false, `brand icon disappeared at ${snapshot.width}px`);
    assert.deepEqual(snapshot.partial, [], `paired toolbar controls split at ${snapshot.width}px`);
    assert.deepEqual(
      snapshot.collapsed,
      Array.from({ length: snapshot.collapsed.length }, (_, index) => index + 1),
      `toolbar did not collapse in priority order at ${snapshot.width}px`,
    );
  }

  for (let index = 1; index < snapshots.length; index++) {
    assert(
      snapshots[index].collapsed.length >= snapshots[index - 1].collapsed.length,
      `toolbar expanded an item while the window was shrinking: ${JSON.stringify(snapshots)}`,
    );
  }

  assert.equal(snapshots[0].collapsed.length, 0, JSON.stringify(snapshots));
  assert(Math.abs(snapshots[0].glyphCenterY["revert-selected"] - 12) <= 1);
  assert(Math.abs(snapshots[0].glyphCenterY["clean-list"] - 12) <= 1);
  const defaultLayout = snapshots.find(snapshot => snapshot.width === 1240);
  assert.deepEqual(defaultLayout?.collapsed, [1, 2]);
  assert.equal(defaultLayout?.toolsCompact, false);
  assert(snapshots.some(snapshot => snapshot.collapsed.length > 0 && snapshot.collapsed.length < 10));
  assert(snapshots.at(-1).cleanListCompact);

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
