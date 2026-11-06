import assert from "node:assert/strict";
import test from "node:test";
import { createFormatterHarness as formatter } from "./helpers/formatter.js";

const isDark = harness => harness.theme.documentElement.classList.contains("dark");

test("the formatter follows a theme change made in the main window", () => {
  const harness = formatter(() => undefined);
  harness.theme.writeStorage("vauta-theme", "dark");
  assert.equal(isDark(harness), true);
  harness.theme.writeStorage("vauta-theme", "light");
  assert.equal(isDark(harness), false);
});

test("Auto follows the system appearance while the formatter stays open", () => {
  const harness = formatter(() => undefined);
  harness.theme.writeStorage("vauta-theme", "auto");
  harness.theme.setSystemDark(true);
  assert.equal(isDark(harness), true);
  harness.theme.setSystemDark(false);
  assert.equal(isDark(harness), false);
});

test("an explicit theme ignores system appearance changes", () => {
  const harness = formatter(() => undefined);
  harness.theme.writeStorage("vauta-theme", "light");
  harness.theme.setSystemDark(true);
  assert.equal(isDark(harness), false);
});

test("unreadable theme storage keeps the formatter on the automatic theme", () => {
  const harness = formatter(() => undefined);
  harness.theme.failStorageReads(true);
  harness.theme.setSystemDark(true);
  assert.equal(isDark(harness), true);
  harness.theme.setSystemDark(false);
  assert.equal(isDark(harness), false);
});
