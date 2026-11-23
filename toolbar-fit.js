// The toolbar drops button labels in one fixed order, chosen by measuring what
// fits. Viewport breakpoints cannot do this: page zoom, the macOS window
// controls, fullscreen, and label text all change the room the buttons need.
// Every density keeps every control in place; only labels collapse to icons.
export const TOOLBAR_DENSITIES = Object.freeze([
  "",
  "selection",
  "selection secondary",
  "selection secondary primary",
]);

// Minimum space between the selection group and the groups beside it.
export const TOOLBAR_GROUP_SEPARATION = 16;

export function installToolbarFit({ toolbar, view, ResizeObserver, MutationObserver, getComputedStyle, fonts }) {
  const leading = toolbar.querySelector(".toolbar-leading");
  const center = toolbar.querySelector(".toolbar-center");
  const actions = toolbar.querySelector(".toolbar-actions");
  const selection = toolbar.querySelector(".selection-toolbar");
  const count = toolbar.querySelector(".selection-count");

  const fits = () => {
    const style = getComputedStyle(toolbar);
    const room = toolbar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const gap = parseFloat(style.columnGap) || 0;
    const needed = leading.getBoundingClientRect().width + actions.getBoundingClientRect().width
      + 2 * gap + selection.scrollWidth + 2 * TOOLBAR_GROUP_SEPARATION;
    // scrollWidth rounds to whole pixels.
    return needed <= room + 0.5;
  };

  // The count shows only beside the group with room to spare, so a longer
  // count never moves or clips the selection actions.
  const fitCount = () => {
    count.style.visibility = "";
    const room = selection.getBoundingClientRect().left - center.getBoundingClientRect().left - TOOLBAR_GROUP_SEPARATION;
    if (count.scrollWidth > room) count.style.visibility = "hidden";
  };

  const fit = () => {
    if (toolbar.clientWidth === 0) return;
    for (const density of TOOLBAR_DENSITIES) {
      toolbar.dataset.compact = density;
      if (fits()) break;
    }
    fitCount();
  };

  // Density depends only on the toolbar's room, so selecting cells never
  // changes button labels. A count change only rechecks the count. WebKit
  // does not report a page zoom change to ResizeObserver, so window resizes
  // and the root attributes that carry zoom, the window-control inset, and
  // fullscreen also refit.
  new ResizeObserver(fit).observe(toolbar);
  view.addEventListener("resize", fit);
  new MutationObserver(fit).observe(toolbar.ownerDocument.documentElement, {
    attributes: true, attributeFilter: ["style", "data-zoom-percent", "data-fullscreen", "data-platform"],
  });
  const countObserver = new MutationObserver(fitCount);
  countObserver.observe(count, { childList: true, characterData: true, subtree: true });
  fonts?.ready.then(fit, () => {});
  fit();
  return { fit };
}
