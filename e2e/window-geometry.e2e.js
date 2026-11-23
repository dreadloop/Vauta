import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { invoke } from "./journey-helpers.js";

const FILE_NAME = "window-geometry.json";

function readSaved(appDataDirectory) {
  try {
    return JSON.parse(readFileSync(path.join(appDataDirectory, FILE_NAME), "utf8"));
  } catch {
    return null;
  }
}

function sameFrame(actual, expected) {
  return ["x", "y", "width", "height"].every(key => Math.abs(actual[key] - expected[key]) <= 1);
}

// The outer frame, including the title bar, must fit the work area. `width` and `height` are inner sizes.
function inside(frame, [x, y, width, height]) {
  return frame.x >= x - 1 && frame.y >= y - 1
    && frame.x + frame.outerWidth <= x + width + 1 && frame.y + frame.outerHeight <= y + height + 1;
}

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function waitForWindow(browser, predicate, message) {
  let geometry;
  await browser.waitUntil(async () => predicate(geometry = await invoke(browser, "get_e2e_window_geometry")), 5_000, message)
    .catch(error => { throw new Error(`${message}: ${JSON.stringify(geometry)}`, { cause: error }); });
  return geometry;
}

async function waitForSaved(browser, appDataDirectory, predicate, message) {
  let saved;
  await browser.waitUntil(async () => predicate(saved = readSaved(appDataDirectory)), 5_000, message)
    .catch(error => { throw new Error(`${message}: ${JSON.stringify(saved)}`, { cause: error }); });
  return saved;
}

export async function runWindowGeometry(browser, fixture, context) {
  const { appDataDirectory } = context;
  const restart = async () => {
    browser = (await context.restart()).browser;
    await browser.waitForText("#track-count", "2 tracks");
  };
  await browser.waitForText("#track-count", "2 tracks");
  const initial = await invoke(browser, "get_e2e_window_geometry");
  assert.equal(initial.maximized, false);
  const area = initial.workAreas.find(candidate => inside(initial, candidate)) ?? initial.workAreas[0];
  assert(area, "Expected at least one monitor");
  assert(area[2] >= 1100 && area[3] >= 700, `The display is too small for this journey: ${JSON.stringify(area)}`);

  // A moved and resized window is saved after the change settles and comes back in place.
  const chosen = { x: area[0] + 37, y: area[1] + 29, width: 1000, height: 600 };
  await invoke(browser, "set_e2e_window_geometry", { frame: [chosen.x, chosen.y, chosen.width, chosen.height], maximized: false });
  await waitForWindow(browser, geometry => sameFrame(geometry, chosen), "Expected the requested frame");
  const saved = await waitForSaved(browser, appDataDirectory, value => value && sameFrame(value, chosen),
    "Expected the moved frame to be saved");
  assert.equal(saved.maximized, false);
  await restart();
  let restored = await invoke(browser, "get_e2e_window_geometry");
  assert(sameFrame(restored, chosen), `Expected ${JSON.stringify(chosen)}, got ${JSON.stringify(restored)}`);
  assert.equal(restored.maximized, false);

  // A maximized window keeps its normal frame, so unmaximizing after a restart returns to it.
  await invoke(browser, "set_e2e_window_geometry", { frame: null, maximized: true });
  await waitForWindow(browser, geometry => geometry.maximized, "Expected the window to maximize");
  await waitForSaved(browser, appDataDirectory, value => value?.maximized === true && sameFrame(value, chosen),
    "Expected the maximized state to be saved with the normal frame");
  await restart();
  await waitForWindow(browser, geometry => geometry.maximized, "Expected the window to restore maximized");
  await invoke(browser, "set_e2e_window_geometry", { frame: null, maximized: false });
  await waitForWindow(browser, geometry => !geometry.maximized && sameFrame(geometry, chosen),
    "Expected unmaximizing to return to the saved frame");
  await waitForSaved(browser, appDataDirectory, value => value?.maximized === false && sameFrame(value, chosen),
    "Expected the unmaximized state to be saved");

  // A frame on a display that is no longer connected is resized to fit and centered on a connected one.
  const file = path.join(appDataDirectory, FILE_NAME);
  const disconnected = JSON.stringify({ x: area[0] - 60_000, y: area[1] - 60_000, width: 50_000, height: 50_000, maximized: false });
  writeFileSync(file, disconnected);
  await restart();
  restored = await invoke(browser, "get_e2e_window_geometry");
  assert(restored.workAreas.some(candidate => inside(restored, candidate)),
    `Expected the outer frame inside a connected display, got ${JSON.stringify(restored)}`);

  // Fitting the window to this display does not replace the saved frame when nothing changed.
  await delay(1_500);
  assert.equal(readFileSync(file, "utf8"), disconnected, "Expected an untouched session to keep the saved frame");

  // Without a saved frame, maximizing right away still saves a normal frame to return to.
  rmSync(file);
  await restart();
  const opening = await invoke(browser, "get_e2e_window_geometry");
  await delay(1_500);
  assert.equal(readSaved(appDataDirectory), null, "Expected an untouched first session to write nothing");
  await invoke(browser, "set_e2e_window_geometry", { frame: null, maximized: true });
  await waitForWindow(browser, geometry => geometry.maximized, "Expected the window to maximize");
  await waitForSaved(browser, appDataDirectory, value => value?.maximized === true && sameFrame(value, opening),
    "Expected a first maximize to be saved with the opening frame");

  // An unreadable file keeps the default size instead of blocking startup.
  writeFileSync(file, "{");
  await restart();
  restored = await invoke(browser, "get_e2e_window_geometry");
  assert.deepEqual([restored.width, restored.height], [initial.width, initial.height]);
  assert.equal(restored.maximized, false);
}
