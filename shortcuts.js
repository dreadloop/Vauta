import { shortcutLabel } from "./track-state.js";

// One table of Vauta's own keyboard shortcuts feeds the shortcuts sheet and the key hints in
// Vauta's menus, so the two cannot disagree. Each entry lists the key labels a
// person presses on that platform; an entry with no labels is left out there.

const isMacPlatform = platform => /Mac|iPhone|iPad/.test(platform);

const shortcutKeyLabels = {
  open: platform => [shortcutLabel("O", platform)],
  save: platform => [shortcutLabel("S", platform)],
  zoom: platform => [shortcutLabel("=", platform), shortcutLabel("-", platform), shortcutLabel("0", platform)],
  settings: platform => (isMacPlatform(platform) ? ["⌘,"] : []),
  shortcuts: platform => [shortcutLabel("/", platform)],
  move: () => ["←↑↓→"],
  moveToEdge: platform => [isMacPlatform(platform) ? "⌘←↑↓→" : "Ctrl+←↑↓→"],
  rowEnds: () => ["Home", "End"],
  page: () => ["Page Up", "Page Down"],
  extend: platform => [isMacPlatform(platform) ? "⇧←↑↓→" : "Shift+←↑↓→"],
  nextCell: platform => (isMacPlatform(platform) ? ["⇥", "⇧⇥"] : ["Tab", "Shift+Tab"]),
  selectAll: platform => [shortcutLabel("A", platform)],
  clearSelection: () => ["Esc"],
  cellMenu: platform => (isMacPlatform(platform) ? ["⇧F10"] : ["Menu", "Shift+F10"]),
  edit: platform => [isMacPlatform(platform) ? "↩" : "Enter"],
  finishEdit: platform => [isMacPlatform(platform) ? "↩" : "Enter", "Esc"],
  clear: platform => (isMacPlatform(platform) ? ["⌫", "⌦"] : ["Backspace", "Delete"]),
  lineBreak: platform => [isMacPlatform(platform) ? "⇧↩" : "Shift+Enter"],
  copy: platform => [shortcutLabel("C", platform)],
  paste: platform => [shortcutLabel("V", platform)],
  revert: platform => [shortcutLabel("R", platform)],
  // Ctrl+Shift+Z also works on Windows, and Ctrl+Y on Linux.
  undo: platform => [shortcutLabel("Z", platform), /^Win/.test(platform) ? "Ctrl+Y" : shortcutLabel("Z", platform, { shift: true })],
  find: platform => [shortcutLabel("F", platform)],
  replace: platform => [shortcutLabel("F", platform, { shift: true })],
  nextMatch: platform => (isMacPlatform(platform) ? ["↩", "⇧↩"] : ["Enter", "Shift+Enter"]),
  preview: () => ["Space"],
  stepPreview: () => ["←↑↓→"],
  replaceCover: platform => [shortcutLabel("V", platform)],
  closePreview: () => ["Space", "Esc"],
};

export function shortcutKeys(id, platform) {
  const labels = shortcutKeyLabels[id];
  if (!labels) throw new Error(`Unknown shortcut ${id}`);
  return labels(platform);
}

const shortcutGroups = [
  { title: "General", items: [
    ["open", "Open music"],
    ["save", "Save all"],
    ["zoom", "Zoom", "In, out, actual size"],
    ["settings", "Settings"],
    ["shortcuts", "Keyboard shortcuts"],
  ] },
  { title: "Selection", items: [
    ["move", "Move between cells"],
    ["moveToEdge", "Move to the edge of the grid"],
    ["rowEnds", "Start or end of the row"],
    ["page", "Move one page"],
    ["extend", "Extend the selection", "Or Shift with the keys above"],
    ["nextCell", "Next or previous cell"],
    ["selectAll", "Select all"],
    ["clearSelection", "Clear the selection"],
    ["cellMenu", "Cell menu"],
  ] },
  { title: "Editing", items: [
    ["edit", "Edit a cell, or start typing"],
    ["finishEdit", "Finish or cancel an edit"],
    ["lineBreak", "New line", "In Comment or Lyrics"],
    ["clear", "Clear selected cells"],
    ["copy", "Copy"],
    ["paste", "Paste"],
    ["revert", "Revert to saved"],
    ["undo", "Undo, redo"],
  ] },
  { title: "Find", items: [
    ["find", "Find"],
    ["replace", "Find and replace"],
    ["nextMatch", "Next or previous match", "In the Find field"],
  ] },
  { title: "Cover art", items: [
    ["preview", "Preview the cover", "On an Art cell"],
    ["stepPreview", "Previous or next track", "In the preview"],
    ["replaceCover", "Paste a new image", "In the preview"],
    ["closePreview", "Close the preview"],
  ] },
];

// Returns the sheet's groups for one platform, leaving out shortcuts it lacks.
export function shortcutSheetGroups(platform) {
  return shortcutGroups.map(({ title, items }) => ({
    title,
    items: items
      .map(([id, label, context = ""]) => ({ id, label, context, keys: shortcutKeys(id, platform) }))
      .filter(item => item.keys.length),
  }));
}

export function renderShortcutSheet(document, container, platform) {
  const sections = shortcutSheetGroups(platform).map(group => {
    const section = document.createElement("section");
    section.className = "shortcut-group";
    const heading = document.createElement("h3");
    heading.textContent = group.title;
    const list = document.createElement("dl");
    for (const item of group.items) {
      const row = document.createElement("div");
      row.className = "shortcut-row";
      const term = document.createElement("dt");
      term.textContent = item.label;
      if (item.context) {
        const context = document.createElement("span");
        context.className = "shortcut-context";
        context.textContent = item.context;
        term.append(context);
      }
      const keys = document.createElement("dd");
      for (const label of item.keys) {
        const key = document.createElement("kbd");
        key.textContent = label;
        keys.append(key);
      }
      row.append(term, keys);
      list.append(row);
    }
    section.append(heading, list);
    return section;
  });
  container.replaceChildren(...sections);
}
