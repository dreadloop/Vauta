const tauri = window.__TAURI__;
if (!tauri) throw new Error("Vauta must run inside the Tauri desktop app.");
const { invoke, convertFileSrc } = tauri.core;
const getCurrentWindow = tauri.window.getCurrentWindow;

const state = { tracks: [], selected: new Set(), editing: null, sort: { column: null, direction: 0 }, undo: [], redo: [], clipboard: null };
const $ = (selector) => document.querySelector(selector);
const body = $("#track-grid tbody");
const editable = ["title", "artist", "album", "coverPath", "filename"];
const status = (text) => $("#status").textContent = text;
const assetUrl = (path) => path ? convertFileSrc(path) : "";
const columnDefaults = { row: 48, title: 240, artist: 200, album: 200, cover_path: 100, filename: 255 };
const columnWidths = { ...columnDefaults, ...JSON.parse(localStorage.getItem("vauta-column-widths") || "{}") };

function applyColumnWidths() {
  const table = $("#track-grid");
  Object.entries(columnWidths).forEach(([column, width]) => table.querySelector(`col[data-column="${column}"]`).style.width = `${width}px`);
  table.style.width = `${Object.values(columnWidths).reduce((total, width) => total + width, 0)}px`;
}
function setupResizableColumns() {
  applyColumnWidths();
  document.querySelectorAll("#track-grid th[data-column]").forEach(header => {
    const column = header.dataset.column;
    const handle = document.createElement("span"); handle.className = "column-resizer"; header.append(handle);
    handle.addEventListener("pointerdown", event => {
      event.preventDefault(); event.stopPropagation(); handle.setPointerCapture(event.pointerId); handle.classList.add("dragging");
      const startX = event.clientX, startWidth = columnWidths[column];
      const resize = move => { columnWidths[column] = Math.max(column === "cover_path" ? 72 : 110, startWidth + move.clientX - startX); applyColumnWidths(); };
      const finish = () => { handle.classList.remove("dragging"); localStorage.setItem("vauta-column-widths", JSON.stringify(columnWidths)); window.removeEventListener("pointermove", resize); window.removeEventListener("pointerup", finish); };
      window.addEventListener("pointermove", resize); window.addEventListener("pointerup", finish, { once: true });
    });
  });
}
setupResizableColumns();

function sortTracks(column) {
  state.sort = state.sort.column === column
    ? { column, direction: state.sort.direction === 1 ? -1 : state.sort.direction === -1 ? 0 : 1 }
    : { column, direction: 1 };
  const field = column === "cover_path" ? "coverPath" : column;
  if (state.sort.direction === 0) state.tracks.sort((a, b) => a.originalIndex - b.originalIndex);
  else state.tracks.sort((a, b) => {
    const left = field === "coverPath" ? (a.coverPath ? "artwork" : "") : (a[field] || "");
    const right = field === "coverPath" ? (b.coverPath ? "artwork" : "") : (b[field] || "");
    return left.localeCompare(right, undefined, { sensitivity: "base", numeric: true }) * state.sort.direction;
  });
  state.selected.clear();
  document.querySelectorAll("#track-grid th[data-column]").forEach(header => {
    const active = header.dataset.column === state.sort.column;
    header.setAttribute("aria-sort", active ? (state.sort.direction === 1 ? "ascending" : state.sort.direction === -1 ? "descending" : "none") : "none");
  });
  render();
}
document.querySelectorAll("#track-grid th[data-column]").forEach(header => header.addEventListener("click", () => sortTracks(header.dataset.column)));

function trackId(row, key) { return `${row}:${key}`; }
function checkpoint() { state.undo.push(structuredClone(state.tracks)); if (state.undo.length > 50) state.undo.shift(); state.redo = []; }
function undo() { const previous = state.undo.pop(); if (!previous) return status("Nothing to undo."); state.redo.push(structuredClone(state.tracks)); state.tracks = previous; state.selected.clear(); state.editing = null; render(); status("Undid last change."); }
function redo() { const next = state.redo.pop(); if (!next) return status("Nothing to redo."); state.undo.push(structuredClone(state.tracks)); state.tracks = next; state.selected.clear(); state.editing = null; render(); status("Redid last change."); }
function selectedRows() { return [...new Set([...state.selected].map(key => Number(key.split(":")[0])))]; }
function updateControls() { const hasTracks = state.tracks.length > 0; ["#save-all", "#clear-tag", "#remove-rows"].forEach(id => $(id).disabled = !hasTracks); $("#track-count").textContent = `${state.tracks.length} track${state.tracks.length === 1 ? "" : "s"}`; }
function render() {
  body.replaceChildren();
  state.tracks.forEach((track, row) => {
    const tr = document.createElement("tr"); if (track.dirty) tr.classList.add("dirty");
    tr.innerHTML = `<td class="row-number">${row + 1}</td>`;
    editable.forEach(key => {
      const td = document.createElement("td"); td.className = "cell"; td.dataset.row = row; td.dataset.key = key; td.tabIndex = 0;
      if (state.selected.has(trackId(row, key))) td.classList.add("selected");
      if (key === "coverPath") td.innerHTML = track.coverPath ? `<img class="cover" alt="Cover art" src="${assetUrl(track.coverPath)}">` : '<span class="cover-placeholder">No artwork</span>';
      else td.textContent = track[key] || "";
      tr.append(td);
    }); body.append(tr);
  }); updateControls();
}
function refreshSelection() {
  body.querySelectorAll("td.cell.selected").forEach(cell => cell.classList.remove("selected"));
  state.selected.forEach(id => {
    const [row, key] = id.split(":");
    body.querySelector(`td[data-row="${row}"][data-key="${key}"]`)?.classList.add("selected");
  });
}
function selectRange(anchor, target) {
  const firstRow = Math.min(anchor.row, target.row), lastRow = Math.max(anchor.row, target.row);
  const firstColumn = Math.min(editable.indexOf(anchor.key), editable.indexOf(target.key));
  const lastColumn = Math.max(editable.indexOf(anchor.key), editable.indexOf(target.key));
  state.selected.clear();
  for (let row = firstRow; row <= lastRow; row++) for (let column = firstColumn; column <= lastColumn; column++) state.selected.add(trackId(row, editable[column]));
  refreshSelection();
}
function selectCell(row, key, additive = false) {
  if (!additive) state.selected.clear();
  state.selected.add(trackId(row, key));
  refreshSelection();
  $("#grid-wrap").focus();
}
function commitEdit(value) {
  if (!state.editing) return; const { row, key } = state.editing;
  checkpoint();
  const targets = [...state.selected].filter(id => id.endsWith(`:${key}`));
  (targets.length ? targets : [trackId(row, key)]).forEach(id => { const r = Number(id.split(":")[0]); state.tracks[r][key] = value; state.tracks[r].dirty = true; });
  state.editing = null; render();
}
function editCell(row, key) {
  if (key === "coverPath") { pickCover(row); return; }
  state.selected.clear(); state.selected.add(trackId(row, key)); state.editing = { row, key }; render();
  const td = body.querySelector(`td[data-row="${row}"][data-key="${key}"]`); const input = document.createElement("input"); input.value = state.tracks[row][key] || ""; td.replaceChildren(input); input.focus(); input.select(); input.addEventListener("keydown", e => { if (e.key === "Enter") commitEdit(input.value); if (e.key === "Escape") { state.editing = null; render(); } }); input.addEventListener("blur", () => commitEdit(input.value), { once: true });
}
async function pickCover(row) { const path = await invoke("select_cover_art"); if (path) { checkpoint(); state.tracks[row].coverPath = path; state.tracks[row].coverChanged = true; state.tracks[row].dirty = true; render(); } }
async function addPaths(paths) { if (!paths.length) return; status("Reading MP3 tags…"); try { const incoming = await invoke("load_tracks", { paths }); const known = new Set(state.tracks.map(t => t.path)); const newTracks = incoming.filter(t => !known.has(t.path)); const startIndex = state.tracks.length; state.tracks.push(...newTracks.map((t, offset) => ({ ...t, originalFilename: t.filename, originalIndex: startIndex + offset, dirty: false, coverChanged: false }))); state.selected.clear(); render(); $("#drop-zone").classList.toggle("hidden", state.tracks.length > 0); $("#grid-wrap").classList.toggle("hidden", state.tracks.length === 0); status(`Loaded ${newTracks.length} track${newTracks.length === 1 ? "" : "s"}.`); } catch (error) { status(`Could not load tracks: ${error}`); } }

const openModal = $("#open-modal");
$("#open-directory").onclick = $("#open-directory-empty").onclick = () => openModal.classList.remove("hidden");
$("#close-open-modal").onclick = () => openModal.classList.add("hidden");
$("#pick-files").onclick = async () => { openModal.classList.add("hidden"); try { const paths = await invoke("select_mp3_files"); if (paths?.length) addPaths(paths); } catch (error) { status(`Could not open MP3 picker: ${error}`); } };
$("#pick-folders").onclick = async () => { openModal.classList.add("hidden"); try { const paths = await invoke("select_directories"); if (paths?.length) addPaths(paths); } catch (error) { status(`Could not open folder picker: ${error}`); } };
document.documentElement.classList.toggle("dark", $("#dark-mode").checked);
$("#dark-mode").onchange = e => document.documentElement.classList.toggle("dark", e.target.checked);
let selectionAnchor = null;
let selectionDrag = false;
let ignoreGridClick = false;
body.addEventListener("pointerdown", e => {
  const td = e.target.closest("td.cell"); if (!td || state.editing) return;
  e.preventDefault();
  const target = { row: +td.dataset.row, key: td.dataset.key };
  if (e.shiftKey && selectionAnchor) selectRange(selectionAnchor, target);
  else { selectionAnchor = target; selectRange(target, target); }
  selectionDrag = true; ignoreGridClick = true; $("#grid-wrap").focus();
});
window.addEventListener("pointermove", e => {
  if (!selectionDrag || !selectionAnchor) return;
  const td = document.elementFromPoint(e.clientX, e.clientY)?.closest("td.cell");
  if (td) selectRange(selectionAnchor, { row: +td.dataset.row, key: td.dataset.key });
});
window.addEventListener("pointerup", () => { selectionDrag = false; });
body.addEventListener("click", e => { const td = e.target.closest("td.cell"); if (!td) return; if (ignoreGridClick) { ignoreGridClick = false; return; } if (state.editing && +td.dataset.row === state.editing.row && td.dataset.key === state.editing.key) return; selectCell(+td.dataset.row, td.dataset.key, e.metaKey || e.ctrlKey); });
body.addEventListener("dblclick", e => { const td = e.target.closest("td.cell"); if (td) { e.preventDefault(); editCell(+td.dataset.row, td.dataset.key); } });
$("#clear-tag").onclick = () => { if (!state.selected.size) return; checkpoint(); [...state.selected].forEach(id => { const [row, key] = id.split(":"); state.tracks[+row][key] = ""; if (key === "coverPath") state.tracks[+row].coverChanged = true; state.tracks[+row].dirty = true; }); render(); };
$("#remove-rows").onclick = () => { const rows = new Set(selectedRows()); if (!rows.size) return status("Select one or more cells to remove tracks."); checkpoint(); state.tracks = state.tracks.filter((_, i) => !rows.has(i)); state.selected.clear(); render(); $("#drop-zone").classList.toggle("hidden", state.tracks.length > 0); $("#grid-wrap").classList.toggle("hidden", state.tracks.length === 0); };
function showSaveErrors(failed) { const list = $("#save-error-list"); list.replaceChildren(...failed.map(({ filename, error }) => { const item = document.createElement("li"); item.textContent = `${filename}: ${error}`; return item; })); $("#save-error-modal").classList.remove("hidden"); }
$("#close-save-errors").onclick = () => $("#save-error-modal").classList.add("hidden");
$("#save-all").onclick = async () => { const changed = state.tracks.filter(t => t.dirty); if (!changed.length) return status("There are no changes to save."); $("#progress-modal").classList.remove("hidden"); $("#progress-text").textContent = `Saving ${changed.length} track${changed.length === 1 ? "" : "s"}…`; try { const result = await invoke("save_tracks", { tracks: changed, stripMetadata: $("#strip-metadata").checked }); if (!result || !Array.isArray(result.successful) || !Array.isArray(result.failed)) throw new Error("The save operation returned an invalid result."); result.successful.forEach(({ index, path }) => { const track = changed[index]; if (!track) return; track.path = path; track.originalFilename = track.filename; track.coverChanged = false; track.dirty = false; }); const saved = result.successful.length, failed = result.failed.length; status(failed ? `Saved ${saved} track${saved === 1 ? "" : "s"}; ${failed} failed.` : `Saved ${saved} track${saved === 1 ? "" : "s"}.`); render(); if (failed) showSaveErrors(result.failed); } catch (error) { console.error("Vauta save failed", error); status(`Save failed: ${typeof error === "string" ? error : error?.message || error}`); } finally { $("#progress-modal").classList.add("hidden"); } };
$("#grid-wrap").addEventListener("keydown", e => { if (!state.selected.size || state.editing) return; const [row, key] = [...state.selected][0].split(":"); const r = +row, col = editable.indexOf(key); if (e.key === "Delete" || e.key === "Backspace") { $("#clear-tag").click(); e.preventDefault(); } else if (e.key === "Enter") { editCell(r, key); e.preventDefault(); } else if (e.key.startsWith("Arrow")) { const nextRow = Math.max(0, Math.min(state.tracks.length - 1, r + (e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0))); const nextCol = Math.max(0, Math.min(editable.length - 1, col + (e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0))); selectCell(nextRow, editable[nextCol]); e.preventDefault(); } else if (e.key.length === 1 && key !== "coverPath" && !e.metaKey && !e.ctrlKey) { editCell(r, key); const input = body.querySelector("td.cell input"); if (input) { input.value = e.key; input.setSelectionRange(1, 1); } e.preventDefault(); } });
async function mirrorCoverToSystemClipboard(coverPath) {
  if (!navigator.clipboard?.write || !window.ClipboardItem) return;
  try {
    const response = await fetch(assetUrl(coverPath));
    const image = await response.blob();
    await navigator.clipboard.write([new ClipboardItem({ [image.type || "image/jpeg"]: image })]);
  } catch (error) { console.warn("Could not mirror cover art to the system clipboard", error); }
}
window.addEventListener("copy", e => { if (!state.selected.size || state.editing) return; const [row, key] = [...state.selected][0].split(":"); if (key === "coverPath") { const coverPath = state.tracks[+row].coverPath; if (!coverPath) return status("This cell has no cover art to copy."); state.clipboard = { type: "cover", coverPath }; e.preventDefault(); void mirrorCoverToSystemClipboard(coverPath); status("Copied cover art."); return; } const value = state.tracks[+row][key] || ""; state.clipboard = { type: "text", value }; e.preventDefault(); e.clipboardData.setData("text/plain", value); status("Copied cell value."); }, true);
async function clipboardImage(event) {
  const imageItem = [...event.clipboardData.items].find(item => item.type.startsWith("image/"));
  const eventFile = imageItem?.getAsFile() || [...event.clipboardData.files].find(item => item.type.startsWith("image/"));
  if (eventFile) return eventFile;
  if (!navigator.clipboard?.read) return null;
  for (const item of await navigator.clipboard.read()) {
    const type = item.types.find(candidate => candidate.startsWith("image/"));
    if (type) return new File([await item.getType(type)], "clipboard-image", { type });
  }
  return null;
}
window.addEventListener("paste", async e => { if (!state.selected.size || state.editing) return; const [row, key] = [...state.selected][0].split(":"); if (key === "coverPath") { e.preventDefault(); try { const localCover = state.clipboard?.type === "cover" ? state.clipboard.coverPath : null; const file = localCover ? null : await clipboardImage(e); if (!localCover && !file) throw new Error("No image was found on the clipboard."); checkpoint(); const path = localCover || await invoke("save_temp_image_from_bytes", { bytes: Array.from(new Uint8Array(await file.arrayBuffer())) }); [...state.selected].filter(id => id.endsWith(":coverPath")).forEach(id => { const track = state.tracks[+id.split(":")[0]]; track.coverPath = path; track.coverChanged = true; track.dirty = true; }); render(); status("Pasted cover art."); } catch (error) { status(`Could not paste cover art: ${error}`); } return; } const text = e.clipboardData.getData("text/plain") || (state.clipboard?.type === "text" ? state.clipboard.value : ""); if (text) { e.preventDefault(); checkpoint(); const values = text.split(/\r?\n/); const targets = [...state.selected].filter(id => id.endsWith(`:${key}`)); (targets.length ? targets : [trackId(+row, key)]).forEach((id, index) => { const targetRow = +id.split(":")[0]; state.tracks[targetRow][key] = values[Math.min(index, values.length - 1)]; state.tracks[targetRow].dirty = true; }); render(); status("Pasted cell value."); } }, true);
getCurrentWindow().onDragDropEvent(async event => { if (event.payload.type !== "drop") return; const target = document.elementFromPoint(event.payload.position.x, event.payload.position.y)?.closest("td.cell"); const image = event.payload.paths.find(path => /\.(png|jpe?g|webp)$/i.test(path)); if (target?.dataset.key === "coverPath" && image) { const row = +target.dataset.row; checkpoint(); state.tracks[row].coverPath = await invoke("save_temp_image_from_path", { path: image }); state.tracks[row].coverChanged = true; state.tracks[row].dirty = true; render(); } else addPaths(event.payload.paths); });
document.addEventListener("dragover", e => e.preventDefault()); document.addEventListener("drop", e => { e.preventDefault(); });
let closeApproved = false;
document.addEventListener("keydown", event => {
  if (!(event.metaKey || event.ctrlKey)) return;
  if (event.key.toLowerCase() === "s") { event.preventDefault(); $("#save-all").click(); }
  if (event.key.toLowerCase() === "z") { event.preventDefault(); event.shiftKey ? redo() : undo(); }
});
getCurrentWindow().onCloseRequested(async event => {
  if (closeApproved || !state.tracks.some(track => track.dirty)) return;
  event.preventDefault();
  if (window.confirm("You have unsaved changes. Close Vauta without saving them?")) {
    closeApproved = true;
    await getCurrentWindow().close();
  }
});
