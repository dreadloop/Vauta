import assert from "node:assert/strict";
import test from "node:test";

import { formatCoverCellDiagnostics, formatTrackCountDiagnostics } from "../e2e/webdriver-client.js";

test("track-count timeout diagnostics include startup import state", () => {
  assert.equal(formatTrackCountDiagnostics({
    trackCount: "0 tracks",
    status: "Scanning folders and reading audio metadata…",
    importAppearsActive: true,
    importIssuesAvailable: false,
    importIssueSummary: null,
  }), 'actual track count: "0 tracks"; status: "Scanning folders and reading audio metadata…"; import appears active: true; import issues available: false; import issue summary: null');
});

test("cover-cell timeout diagnostics include the cached cell value and content", () => {
  assert.equal(formatCoverCellDiagnostics({
    cellValue: "embedded-artwork||loading",
    cellContent: "<span>…</span>",
    status: "Reverted 1 selected value to its last saved value.",
  }), 'cell data-value: "embedded-artwork||loading"; cell content: "<span>…</span>"; status: "Reverted 1 selected value to its last saved value."');
});
