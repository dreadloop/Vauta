import assert from "node:assert/strict";
import test from "node:test";

import { formatTrackCountDiagnostics } from "../e2e/webdriver-client.js";

test("track-count timeout diagnostics include startup import state", () => {
  assert.equal(formatTrackCountDiagnostics({
    trackCount: "0 tracks",
    status: "Scanning folders and reading audio metadata…",
    importAppearsActive: true,
    importIssuesAvailable: false,
    importIssueSummary: null,
  }), 'actual track count: "0 tracks"; status: "Scanning folders and reading audio metadata…"; import appears active: true; import issues available: false; import issue summary: null');
});
