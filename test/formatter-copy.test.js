import assert from "node:assert/strict";
import test from "node:test";
import * as trackState from "../track-state.js";
import { createFormatterHarness, createFormatterHarness as formatter } from "./helpers/formatter.js";

const ready = { sourcePath: "/fixture/song.mp3", currentFilename: "song.mp3",
  proposedFilename: "Artist - Title.mp3", status: "ready", reason: "" };
const second = { ...ready, sourcePath: "/fixture/second.mp3", currentFilename: "second.mp3" };
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function pending(entry) {
  return { ...entry, proposedFilename: null, status: "pending", reason: null };
}
function discovery(entries) { return { entries: entries.map(pending), limitReached: false }; }
function preview(entries, planId = "plan") {
  return { planId, entries, readyCount: entries.filter(entry => entry.status === "ready").length,
    unchangedCount: entries.filter(entry => entry.status === "unchanged").length,
    failedCount: entries.filter(entry => entry.status === "failed").length, limitReached: false };
}

async function planned(entries = [ready], handler) {
  const ui = formatter((command, args) => {
    if (handler) {
      const result = handler(command, args);
      if (result !== undefined) return result;
    }
    if (command === "collect_filename_sources") return discovery(entries);
    if (command === "plan_filename_renames") return preview(args.paths.map(path =>
      entries.find(entry => entry.sourcePath === path) || { ...ready, sourcePath: path, currentFilename: path.split("/").at(-1) }));
    throw new Error(`Unexpected command: ${command}`);
  });
  ui.add(entries.map(entry => entry.sourcePath));
  await ui.drain();
  return ui;
}
const commands = ui => ui.calls.map(call => call.command);
const rowDetails = ui => ui.$("#result-rows").children[0].children[2].children.at(-1);

test("formatter planning errors retain diagnostics and clear them when status changes", async () => {
  for (const error of [new Error("dependency rejected the operation"), { message: "Could not read the selected folder: access denied" }]) {
    const ui = await planned([ready], command => { if (command === "plan_filename_renames") return Promise.reject(error); });
    const expected = trackState.errorPresentation(error, "Could not preview filenames.");
    assert.equal(ui.$("#operation-status").textContent, expected.message);
    assert.equal(ui.$("#operation-status").title, expected.detail);
    assert.equal(ui.$("#show-error-details").classList.contains("hidden"), false);
    assert.equal(ui.$("#rename-files").disabled, true);
    assert.equal(ui.state.planning, false);
    assert.equal(ui.state.preview, null);
    ui.publishStatus("Preview complete.");
    assert.equal(ui.$("#operation-status").title, "");
    assert.equal(ui.$("#show-error-details").classList.contains("hidden"), true);
  }
});

test("formatter rows keep native guidance visible with accessible full diagnostics", async () => {
  const reasons = ["Could not read tags: parser rejected a frame", "Unknown field '{Composer}'. Use Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year",
    "Already formatted", "The source file changed after preview. Preview filenames again."];
  const entries = reasons.map((reason, index) => ({ ...ready, sourcePath: `/fixture/${index}.mp3`,
    status: reason === "Already formatted" ? "unchanged" : "failed", reason,
    proposedFilename: index % 2 ? "" : ready.proposedFilename }));
  const ui = await planned(entries);
  const rows = ui.$("#result-rows").children;
  assert.equal(rows.length, entries.length);
  for (const [index, entry] of entries.entries()) {
    const row = rows[index];
    const [status, , proposal] = row.children;
    assert.equal(row.attributes.role, "row");
    assert.equal(status.attributes.role, "cell");
    assert.equal(status.textContent, entry.status === "unchanged" ? "Unchanged" : "Problem");
    assert.equal(proposal.attributes.role, "cell");
    assert.equal(proposal.title, entry.reason);
    let displayedReason;
    if (entry.status === "unchanged") {
      assert.equal(proposal.children.some(child => child.type === "button"), false);
      displayedReason = proposal.children.at(-1).textContent;
    } else {
      const details = proposal.children.at(-1);
      assert.equal(details.textContent, "Details");
      assert.equal(details.type, "button");
      assert.equal(details.attributes["aria-label"], `Details for ${entry.currentFilename}`);
      details.onclick();
      assert.equal(ui.$("#error-details-title").textContent, "File details");
      assert.equal(ui.$("#error-details-file").textContent, entry.sourcePath);
      assert.equal(ui.$("#error-details-text").textContent, entry.reason);
      ui.key("Escape");
      const mounted = ui.document.querySelectorAll('[data-row-action="details"]').find(button => button.dataset.sourcePath === entry.sourcePath);
      assert.equal(ui.document.activeElement, mounted);
      displayedReason = proposal.children.at(-2).textContent;
    }
    assert.ok(displayedReason.includes(entry.reason.split(": ", 1)[0]));
    if (entry.reason.includes(": ")) assert.doesNotMatch(displayedReason, /parser rejected a frame/);
  }
});

test("formatter diagnostic dialog bounds raw text, contains focus, and returns focus on dismissal", () => {
  const ui = formatter(async () => {});
  const diagnostic = "Could not read tags: <not markup> & parser details\n" + "x".repeat(20_000);
  ui.publishStatus("Could not read tags.", diagnostic);
  ui.$("#show-error-details").onclick();
  assert.equal(ui.$("#error-details-modal").classList.contains("hidden"), false);
  assert.equal(ui.$("#formatter-app").inert, true);
  assert.equal(ui.$("#error-details-text").textContent, diagnostic.slice(0, 16_384));
  assert.equal(ui.$("#error-details-text").children.length, 0);
  assert.equal(ui.document.activeElement, ui.$("#close-error-details"));
  assert.equal(ui.key("Tab").prevented, true);
  assert.equal(ui.document.activeElement, ui.$("#error-details-text"));
  assert.equal(ui.key("Tab", true).prevented, true);
  assert.equal(ui.document.activeElement, ui.$("#close-error-details"));
  assert.equal(ui.key("Escape").prevented, true);
  assert.equal(ui.$("#error-details-modal").classList.contains("hidden"), true);
  assert.equal(ui.$("#formatter-app").inert, false);
  assert.equal(ui.document.activeElement, ui.$("#show-error-details"));
  assert.equal(ui.$("#error-details-text").textContent, "");
});

test("formatter clears stale status diagnostics and restores focus after row recycling", async () => {
  const ui = await planned([{ ...ready, status: "failed", reason: "Could not read tags: parser detail" }]);
  ui.publishStatus("Could not read tags.", "Could not read tags: stale detail");
  ui.$("#show-error-details").onclick();
  ui.publishStatus("Preview complete.");
  assert.equal(ui.$("#error-details-modal").classList.contains("hidden"), true);
  assert.equal(ui.$("#error-details-text").textContent, "");
  assert.equal(ui.document.activeElement, ui.$("#result-scroll"));
  const details = rowDetails(ui);
  details.onclick();
  ui.filter("failed");
  assert.equal(details.isConnected, false);
  const replacement = rowDetails(ui);
  ui.$("#close-error-details").onclick();
  assert.equal(ui.document.activeElement, replacement, "Return to the same file after its row is recycled");
  ui.filter("failed");
  const rendered = rowDetails(ui);
  assert.equal(ui.document.activeElement, rendered, "A later render preserves focused file identity");
  rendered.onclick();
  ui.filter("ready");
  ui.$("#close-error-details").onclick();
  assert.equal(ui.document.activeElement, ui.$("#result-scroll"), "Use the list when that file is no longer mounted");
});

test("renamed rows keep accessible status and update membership paths for the next preview", async () => {
  const newPath = "/fixture/Artist - Title.mp3";
  const ui = await planned([ready], command => command === "apply_filename_rename_plan"
    ? { renamed: [{ oldPath: ready.sourcePath, newPath }], failed: [] } : undefined);
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.$("#operation-status").textContent, "Files renamed successfully.");
  const [status, , proposal] = ui.$("#result-rows").children[0].children;
  assert.equal(status.attributes.role, "cell");
  assert.equal(status.textContent, "Renamed");
  assert.equal(proposal.children.length, 1);
  assert.equal(proposal.children[0].textContent, ready.proposedFilename);
  assert.equal(proposal.title, "");
  assert.equal(ui.state.entries[0].sourcePath, newPath);
  ui.pattern("{Title}");
  await ui.drain();
  assert.deepEqual(ui.calls.at(-1).args.paths, [newPath]);
});

test("formatter zoom errors preserve the shared diagnostic argument", () => {
  const ui = formatter(async () => {});
  ui.zoomError("Could not change zoom.", "Could not change zoom: native window unavailable");
  assert.equal(ui.$("#operation-status").textContent, "Could not change zoom.");
  assert.equal(ui.$("#operation-status").title, "Could not change zoom: native window unavailable");
});

test("unchanged formatter layout notifications preserve mounted Details controls", async () => {
  const ui = await planned([{ ...ready, status: "failed", reason: "The filename is reserved." }]);
  const button = rowDetails(ui);
  button.focus();
  ui.render();
  ui.$("#result-scroll").clientHeight += 1;
  ui.render();
  assert.equal(rowDetails(ui), button);
  assert.equal(ui.document.activeElement, button);
  button.onclick();
  assert.equal(ui.$("#error-details-text").textContent, "The filename is reserved.");
});

test("adding sources mounts an incoming row immediately, discovers paths, and plans automatically", async () => {
  const scan = deferred();
  const ui = formatter(command => command === "collect_filename_sources" ? scan.promise : preview([ready]));
  ui.add(["/fixture/library"]);
  assert.equal(ui.$("#result-rows").children.length, 1);
  assert.equal(ui.$("#result-rows").children[0].children[1].textContent, "library");
  assert.equal(ui.state.entries[0].reason, "Adding…");
  assert.equal(ui.$("#rename-files").disabled, true);
  assert.deepEqual(commands(ui), []);
  await ui.advance(0);
  assert.deepEqual(commands(ui), ["collect_filename_sources"]);
  scan.resolve(discovery([ready]));
  await ui.drain();
  assert.deepEqual(commands(ui), ["collect_filename_sources", "plan_filename_renames"]);
  assert.deepEqual(ui.calls[0].args.paths, ["/fixture/library"]);
  assert.deepEqual(ui.calls[1].args.paths, [ready.sourcePath]);
  assert.equal(ui.state.entries[0].status, "ready");
  assert.equal(ui.$("#rename-files").textContent, "Rename 1 file");
  assert.equal(ui.$("#rename-files").disabled, false);
});

test("native jobs serialize and a stale plan cannot replace the latest pattern preview", async () => {
  const firstPlan = deferred(), lastPlan = deferred();
  let plans = 0, active = 0, maximum = 0;
  const ui = formatter(async (command, args) => {
    active++; maximum = Math.max(maximum, active);
    try {
      if (command === "collect_filename_sources") return discovery([ready]);
      assert.equal(command, "plan_filename_renames");
      plans++;
      return await (plans === 1 ? firstPlan.promise : lastPlan.promise);
    } finally { active--; }
  });
  ui.add([ready.sourcePath]);
  await ui.advance(0);
  assert.equal(plans, 1);
  ui.pattern("{Album}");
  await ui.advance(250);
  assert.equal(plans, 1, "Pattern edits cannot start a competing native job");
  firstPlan.resolve(preview([{ ...ready, proposedFilename: "stale.mp3" }], "stale"));
  await ui.flush();
  assert.equal(plans, 2);
  assert.equal(ui.state.preview, null);
  assert.notEqual(ui.state.entries[0].proposedFilename, "stale.mp3");
  assert.equal(ui.$("#rename-files").disabled, true);
  assert.equal(ui.calls.at(-1).args.scheme, "{Album}");
  lastPlan.resolve(preview([{ ...ready, proposedFilename: "latest.mp3" }], "latest"));
  await ui.drain();
  assert.equal(maximum, 1);
  assert.equal(ui.state.preview.planId, "latest");
  assert.equal(ui.state.entries[0].proposedFilename, "latest.mp3");
});

test("pattern input immediately invalidates apply and debounces to the final pattern", async () => {
  const ui = await planned();
  ui.pattern("{Title}");
  assert.equal(ui.state.preview, null);
  assert.equal(ui.state.entries[0].status, "pending");
  assert.equal(ui.$("#rename-files").disabled, true);
  ui.$("#rename-files").onclick();
  assert.equal(ui.state.confirming, false);
  await ui.advance(249);
  assert.equal(ui.calls.length, 2);
  ui.pattern("{Album} - {Title}");
  await ui.advance(249);
  assert.equal(ui.calls.length, 2);
  await ui.advance(1);
  assert.equal(ui.calls.length, 3);
  assert.equal(ui.calls.at(-1).args.scheme, "{Album} - {Title}");
  assert.equal(ui.calls.at(-1).command, "plan_filename_renames");
});

test("removing a discovered folder child excludes it from every later native plan", async () => {
  const ui = await planned([ready, second]);
  ui.remove(ready.sourcePath);
  await ui.drain();
  assert.deepEqual(ui.calls.at(-1).args.paths, [second.sourcePath]);
  ui.pattern("{Title}");
  await ui.drain();
  assert.deepEqual(ui.calls.at(-1).args.paths, [second.sourcePath]);
  assert.deepEqual(Array.from(ui.state.entries, entry => entry.sourcePath), [second.sourcePath]);
  assert.equal(commands(ui).filter(command => command === "collect_filename_sources").length, 1);
});

test("removing a known row during another discovery prevents its delayed duplicate from returning", async () => {
  const scan = deferred();
  let scans = 0;
  const ui = await planned([ready], command => {
    if (command === "collect_filename_sources" && ++scans === 2) return scan.promise;
  });
  ui.add(["/fixture/library"]);
  await ui.advance(0);
  ui.remove(ready.sourcePath);
  await ui.advance(0);
  scan.resolve(discovery([ready, second]));
  await ui.drain();
  assert.deepEqual(Array.from(ui.state.entries, entry => entry.sourcePath), [second.sourcePath]);
  assert.deepEqual(ui.calls.at(-1).args.paths, [second.sourcePath]);
});

test("clearing during discovery discards its epoch and processes only later additions", async () => {
  const oldScan = deferred();
  let scans = 0;
  const ui = formatter(command => command === "collect_filename_sources"
    ? (++scans === 1 ? oldScan.promise : discovery([second])) : preview([second]));
  ui.add(["/fixture/old-library"]);
  await ui.advance(0);
  ui.$("#clear-sources").onclick();
  ui.add([second.sourcePath]);
  await ui.advance(0);
  oldScan.resolve(discovery([ready]));
  await ui.drain();
  assert.deepEqual(Array.from(ui.state.entries, entry => entry.sourcePath), [second.sourcePath]);
  assert.deepEqual(commands(ui), ["collect_filename_sources", "collect_filename_sources", "plan_filename_renames"]);
  assert.deepEqual(ui.calls.at(-1).args.paths, [second.sourcePath]);
});

test("additions deduplicate incoming paths and canonical discovery results without rescanning old sources", async () => {
  const ui = await planned();
  ui.add([ready.sourcePath, ready.sourcePath, "/fixture/library", "/fixture/library"]);
  assert.equal(ui.state.entries.length, 2);
  await ui.drain();
  assert.deepEqual(ui.calls[2].args.paths, ["/fixture/library"]);
  assert.deepEqual(ui.calls[3].args.paths, [ready.sourcePath]);
  assert.equal(ui.state.entries.length, 1);
  const count = ui.calls.length;
  ui.add([ready.sourcePath]);
  await ui.drain();
  assert.equal(ui.calls.length, count);
});

test("rename confirmation supports Cancel, Escape and focus trapping, then applies only its exact plan", async () => {
  const ui = await planned([ready], command => command === "apply_filename_rename_plan" ? { renamed: [], failed: [] } : undefined);
  ui.$("#rename-files").onclick();
  assert.equal(ui.state.confirming, true);
  assert.equal(ui.$("#formatter-app").inert, true);
  assert.equal(ui.document.activeElement, ui.$("#cancel-warning"));
  assert.equal(ui.key("Tab").prevented, true);
  assert.equal(ui.document.activeElement, ui.$("#accept-warning"));
  assert.equal(ui.key("Tab", true).prevented, true);
  assert.equal(ui.document.activeElement, ui.$("#cancel-warning"));
  ui.$("#cancel-warning").onclick();
  assert.equal(ui.state.confirming, false);
  assert.equal(ui.document.activeElement, ui.$("#rename-files"));
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.calls.length, 2);
  ui.$("#rename-files").onclick();
  assert.equal(ui.key("Escape").prevented, true);
  assert.equal(ui.state.confirming, false);
  assert.equal(ui.calls.length, 2);
  ui.$("#rename-files").onclick();
  const oldPreview = ui.state.preview;
  ui.state.preview = { ...oldPreview, planId: "unconfirmed" };
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.calls.length, 2, "A substituted plan must be confirmed separately");
  ui.state.preview = oldPreview;
  ui.$("#cancel-warning").onclick();
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.deepEqual(ui.calls.at(-1), { command: "apply_filename_rename_plan", args: { planId: "plan" } });
  assert.equal(ui.$("#warning-modal").classList.contains("hidden"), true);
});

test("an apply refused during an import keeps the preview for another confirmation", async () => {
  const ui = await planned([ready], command => {
    if (command === "apply_filename_rename_plan") return Promise.reject("Finish importing before renaming files.");
  });
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.state.preview.planId, "plan");
  assert.equal(ui.state.entries[0].status, "ready");
  assert.equal(ui.state.completed, false);
  assert.equal(ui.$("#rename-files").disabled, false);
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(commands(ui).filter(command => command === "apply_filename_rename_plan").length, 2);
});

test("a failed single-use apply requires a fresh automatic discovery and preview before another confirmation", async () => {
  let generation = 0;
  const ui = await planned([ready], command => {
    if (command === "plan_filename_renames") return preview([ready], `plan-${++generation}`);
    if (command === "apply_filename_rename_plan") return Promise.reject(new Error("Rename transaction failed: retained diagnostic"));
  });
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.state.preview, null);
  assert.equal(ui.state.entries[0].status, "failed");
  assert.equal(ui.$("#rename-files").disabled, true);
  assert.equal(ui.$("#retry-problems").classList.contains("hidden"), false);
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(commands(ui).filter(command => command === "apply_filename_rename_plan").length, 1);
  ui.$("#retry-problems").onclick();
  assert.equal(ui.state.entries[0].reason, "Adding…");
  await ui.drain();
  assert.deepEqual(commands(ui), ["collect_filename_sources", "plan_filename_renames", "apply_filename_rename_plan", "collect_filename_sources", "plan_filename_renames"]);
  assert.equal(ui.state.preview.planId, "plan-2");
  assert.equal(ui.$("#rename-files").disabled, false);
  assert.equal(ui.state.confirming, false);
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.calls.at(-1).args.planId, "plan-2");
});

test("before a rename, Refresh preview rereads every file instead of narrowing the list to problems", async () => {
  const missingTag = { ...second, status: "failed", proposedFilename: null, reason: "Title is empty." };
  const unchanged = { ...ready, sourcePath: "/fixture/done.mp3", currentFilename: "Artist - Title.mp3", status: "unchanged", reason: "Already formatted." };
  const missing = { sourcePath: "/fixture/missing.mp3", currentFilename: "missing.mp3", proposedFilename: null,
    status: "failed", reason: "Could not access the file: not found" };
  const previewed = [ready, missingTag, unchanged];
  const scans = [];
  const ui = formatter((command, args) => {
    if (command === "collect_filename_sources") {
      scans.push(Array.from(args.paths));
      return { entries: scans.length === 1 ? [...previewed.map(pending), missing] : [missing], limitReached: false };
    }
    if (command === "plan_filename_renames") return preview(args.paths.map(path => previewed.find(entry => entry.sourcePath === path)));
    throw new Error(`Unexpected command: ${command}`);
  });
  ui.add(["/fixture"]);
  await ui.drain();
  assert.equal(ui.$("#retry-problems").classList.contains("hidden"), true, "Retry would drop the ready and unchanged files");
  assert.equal(ui.$("#refresh-preview").disabled, false);
  const rows = Array.from(ui.$("#result-rows").children);
  assert.equal(rows.find(row => row.dataset.sourcePath === unchanged.sourcePath).classList.contains("row-unchanged"), true);
  assert.equal(rows.find(row => row.dataset.sourcePath === ready.sourcePath).classList.contains("row-unchanged"), false);

  ui.$("#refresh-preview").onclick();
  assert.equal(ui.$("#rename-files").disabled, true);
  await ui.drain();
  assert.deepEqual(scans, [["/fixture"], [missing.sourcePath]], "Only discovery problems are scanned again");
  const sorted = paths => Array.from(paths).sort();
  assert.deepEqual(sorted(ui.calls.at(-1).args.paths), sorted(previewed.map(entry => entry.sourcePath)));
  assert.deepEqual(sorted(ui.state.entries.map(entry => entry.sourcePath)), sorted([...previewed, missing].map(entry => entry.sourcePath)));
  assert.equal(ui.state.preview.readyCount, 1);
  assert.equal(ui.$("#rename-files").disabled, false);
  assert.equal(ui.$("#retry-problems").classList.contains("hidden"), true);
});

test("an invalid pattern is explained at the field while files wait without a native plan", async () => {
  const ui = await planned();
  ui.pattern("{Artist} - {Yea");
  assert.equal(ui.$("#scheme-error").textContent, "", "An unfinished field is not flagged while typing");
  await ui.advance(250);
  assert.equal(ui.$("#scheme-error").textContent, "Close the field with }, or type {{ for a literal brace.");
  assert.equal(ui.$("#filename-scheme").attributes["aria-invalid"], "true");
  assert.equal(ui.$("#scheme-example-row").classList.contains("hidden"), true);
  await ui.drain();
  assert.deepEqual(commands(ui), ["collect_filename_sources", "plan_filename_renames"]);
  assert.equal(ui.state.entries[0].status, "waiting");
  assert.equal(ui.$("#result-rows").children[0].children[0].textContent, "No preview");
  assert.equal(ui.$("#count-failed").textContent, "–", "Files do not report the pattern's problem, and no group shows a false zero");
  assert.equal(ui.$("#action-summary").textContent, "Fix the filename pattern to preview 1 file");
  assert.equal(ui.$("#rename-files").disabled, true);
  assert.equal(ui.$("#refresh-preview").disabled, true, "Reading tags again cannot help until the pattern is valid");

  ui.pattern("{Artist} - {Composer}");
  assert.equal(ui.$("#scheme-error").textContent, "Unknown field {Composer}. Use Artist, Title, Album, AlbumArtist, Genre, TrackNumber, DiscNumber, or Year.", "A visible error tracks each edit");
  ui.pattern("{Artist} - {Title}");
  assert.equal(ui.$("#scheme-error").textContent, "", "A fixed pattern clears its error immediately");
  assert.equal(ui.$("#filename-scheme").attributes["aria-invalid"], "false");
  assert.equal(ui.$("#scheme-example-row").classList.contains("hidden"), false);
  await ui.drain();
  assert.deepEqual(commands(ui), ["collect_filename_sources", "plan_filename_renames", "plan_filename_renames"]);
  assert.equal(ui.calls.at(-1).args.scheme, "{Artist} - {Title}");
  assert.equal(ui.$("#rename-files").disabled, false);
});

test("removing an incoming file before discovery starts cancels that native request", async () => {
  const ui = formatter(() => { throw new Error("A removed input must not reach native discovery"); });
  ui.add([ready.sourcePath]);
  ui.$("#result-rows").children[0].children[3].children[0].onclick();
  await ui.drain();
  assert.deepEqual(commands(ui), []);
  assert.equal(ui.state.entries.length, 0);
  assert.equal(ui.$("#rename-files").disabled, true);
});

test("removing an incoming folder while discovery runs prevents all its children from appearing", async () => {
  const scan = deferred();
  const ui = formatter(command => {
    if (command === "collect_filename_sources") return scan.promise;
    throw new Error("Removed folder children must not reach planning");
  });
  ui.add(["/fixture"]);
  await ui.advance(0);
  ui.$("#result-rows").children[0].children[3].children[0].onclick();
  await ui.advance(0);
  scan.resolve(discovery([ready, second]));
  await ui.drain();
  assert.deepEqual(commands(ui), ["collect_filename_sources"]);
  assert.equal(ui.state.entries.length, 0);
  assert.equal(ui.$("#rename-files").disabled, true);
});

test("a source added during planning waits for that job before discovery and the next plan", async () => {
  const oldPlan = deferred();
  let plans = 0;
  const ui = formatter((command, args) => {
    if (command === "collect_filename_sources") return discovery(args.paths.map(path => path === ready.sourcePath ? ready : second));
    if (++plans === 1) return oldPlan.promise;
    return preview([ready, second], "latest");
  });
  ui.add([ready.sourcePath]);
  await ui.advance(0);
  ui.add([second.sourcePath]);
  await ui.advance(0);
  assert.deepEqual(commands(ui), ["collect_filename_sources", "plan_filename_renames"]);
  oldPlan.resolve(preview([ready], "stale"));
  await ui.drain();
  assert.deepEqual(commands(ui), ["collect_filename_sources", "plan_filename_renames", "collect_filename_sources", "plan_filename_renames"]);
  assert.deepEqual(ui.calls[2].args.paths, [second.sourcePath]);
  assert.deepEqual(ui.calls[3].args.paths, [ready.sourcePath, second.sourcePath]);
  assert.equal(ui.state.preview.planId, "latest");
});

test("discovery failures stay visible, remain outside planning, and can be removed", async () => {
  const failure = { sourcePath: "/fixture/missing.mp3", currentFilename: "missing.mp3",
    proposedFilename: null, status: "failed", reason: "Could not access the file: permission denied" };
  const ui = formatter(command => command === "collect_filename_sources"
    ? { entries: [pending(ready), failure], limitReached: false } : preview([ready]));
  ui.add(["/fixture"]);
  await ui.drain();
  assert.deepEqual(ui.calls[1].args.paths, [ready.sourcePath]);
  assert.equal(ui.state.entries.find(entry => entry.sourcePath === failure.sourcePath).discoveryProblem, true);
  ui.filter("failed");
  assert.equal(ui.$("#result-rows").children.length, 1);
  rowDetails(ui).onclick();
  assert.equal(ui.$("#error-details-text").textContent, failure.reason);
  ui.key("Escape");
  ui.remove(failure.sourcePath);
  await ui.drain();
  assert.deepEqual(Array.from(ui.state.entries, entry => entry.sourcePath), [ready.sourcePath]);
  assert.deepEqual(ui.calls.at(-1).args.paths, [ready.sourcePath]);
});

test("removing one active discovery input keeps only the other input and its canonical results", async () => {
  const firstScan = deferred();
  const child = { ...ready, sourcePath: "/fixture/library/song.mp3" };
  let scans = 0;
  const ui = formatter((command, args) => {
    if (command === "collect_filename_sources") return ++scans === 1 ? firstScan.promise : discovery([second]);
    assert.deepEqual(Array.from(args.paths), [second.sourcePath]);
    return preview([second]);
  });
  ui.add(["/fixture/library", second.sourcePath]);
  await ui.advance(0);
  ui.remove("/fixture/library");
  await ui.advance(0);
  firstScan.resolve(discovery([child, second]));
  await ui.drain();
  assert.deepEqual(commands(ui), ["collect_filename_sources", "collect_filename_sources", "plan_filename_renames"]);
  assert.deepEqual(ui.calls[1].args.paths, [second.sourcePath]);
  assert.deepEqual(Array.from(ui.state.entries, entry => entry.sourcePath), [second.sourcePath]);
  assert.equal(ui.state.entries[0].status, "ready");
});


test("empty folder discovery gives feedback and restores the empty preview", async () => {
  const ui = formatter(command => {
    assert.equal(command, "collect_filename_sources");
    return { entries: [], limitReached: false };
  });
  ui.add(["/fixture/empty-folder"]);
  await ui.drain();
  assert.equal(ui.state.entries.length, 0);
  assert.equal(ui.$("#operation-status").textContent, "No audio files were found.");
  assert.equal(ui.$("#review-content").classList.contains("hidden"), true);
  assert.equal(ui.$("#rename-files").disabled, true);
});

test("the row context menu opens from the keyboard and restores focus on Escape", async () => {
  const ui = await planned();
  const remove = ui.document.querySelectorAll(".row-remove")[0];
  remove.focus();
  let prevented = false;
  remove.onkeydown({ type: "keydown", key: "F10", shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(ui.$("#row-context-menu").classList.contains("hidden"), false);
  assert.equal(ui.document.activeElement, ui.$("#remove-context-track"));
  ui.key("Escape");
  assert.equal(ui.$("#row-context-menu").classList.contains("hidden"), true);
  assert.equal(ui.document.activeElement, remove);
  remove.onkeydown({ type: "keydown", key: "ContextMenu", preventDefault() {} });
  ui.$("#remove-context-track").onclick();
  await ui.drain();
  assert.equal(ui.state.entries.length, 0);
  assert.equal(commands(ui).includes("apply_filename_rename_plan"), false);
});

test("formatter invalidates Rename during debounce and native planning", async () => {
  const entry = { sourcePath: "/fixture/source.mp3", currentFilename: "source.mp3", proposedFilename: "Title.mp3", status: "ready", reason: "" };
  let finishPlan;
  const ui = createFormatterHarness(command => {
    if (command === "collect_filename_sources") return { entries: [{ ...entry, status: "pending" }], limitReached: false };
    return new Promise(resolve => { finishPlan = resolve; });
  });
  ui.add([entry.sourcePath]);
  await ui.advance(0);
  finishPlan({ planId: "old", readyCount: 1, entries: [entry] });
  await ui.flush();
  assert.equal(ui.$("#rename-files").disabled, false);
  ui.pattern("{Title}");
  assert.equal(ui.state.preview, null);
  assert.equal(ui.$("#rename-files").disabled, true);
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.state.confirming, false);
  await ui.advance(250);
  assert.equal(ui.state.planning, true);
  ui.$("#rename-files").onclick();
  await ui.$("#accept-warning").onclick();
  assert.equal(ui.calls.filter(call => call.command === "apply_filename_rename_plan").length, 0);
  finishPlan({ planId: "new", readyCount: 1, entries: [entry] });
  await ui.drain();
  assert.equal(ui.$("#rename-files").disabled, false);
});

test("formatter preview and confirmed apply stay exclusive across asynchronous responses", async () => {
  const entry = { sourcePath: "/fixture/source.mp3", currentFilename: "source.mp3", proposedFilename: "Title.mp3", status: "ready", reason: "" };
  let finishPlan, finishApply;
  const ui = createFormatterHarness(command => {
    if (command === "collect_filename_sources") return { entries: [{ ...entry, status: "pending" }], limitReached: false };
    return new Promise(resolve => { if (command === "plan_filename_renames") finishPlan = resolve; else finishApply = resolve; });
  });
  ui.add([entry.sourcePath]);
  await ui.advance(0);
  ui.$("#rename-files").onclick();
  assert.deepEqual(ui.calls.map(call => call.command), ["collect_filename_sources", "plan_filename_renames"]);
  assert.equal(ui.$("#rename-files").disabled, true);
  finishPlan({ planId: "new", readyCount: 1, entries: [entry] });
  await ui.flush();
  ui.$("#rename-files").onclick();
  assert.equal(ui.state.confirming, true);
  const applying = ui.$("#accept-warning").onclick();
  await ui.flush();
  ui.add(["/fixture/later.mp3"]);
  ui.$("#rename-files").onclick();
  assert.deepEqual(ui.calls.map(call => call.command), ["collect_filename_sources", "plan_filename_renames", "apply_filename_rename_plan"]);
  assert.equal(ui.calls.at(-1).args.planId, "new");
  assert.equal(ui.state.entries.length, 1);
  assert.equal(ui.state.pendingInputs.length, 0);
  finishApply({ renamed: [{ oldPath: entry.sourcePath, newPath: "/fixture/Title.mp3" }], failed: [] });
  await applying;
  assert.equal(ui.state.preview, null, "A confirmed plan remains single-use");
  assert.equal(ui.state.entries[0].status, "renamed");
  assert.equal(ui.state.entries[0].sourcePath, "/fixture/Title.mp3");
});

test("a new filename carries its full text as a tooltip, and a reason keeps its own", async () => {
  const clash = { ...second, status: "failed", reason: "Another selected file generates the same filename." };
  const ui = await planned([ready, clash], () => undefined);
  const [plain, failed] = ui.$("#result-rows").children.map(row => row.children[2]);
  assert.equal(plain.children[0].title, ready.proposedFilename);
  assert.equal(failed.children[0].title, ready.proposedFilename);
  assert.equal(failed.title, clash.reason);
});
