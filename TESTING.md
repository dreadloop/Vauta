# Testing Vauta

Vauta's tests prioritize the operations that can damage or incorrectly modify a music file. The complete local check is:

```sh
npm run check
```

This runs the frontend tests, Rust tests, and Rust static analysis. No test reads from or writes to a personal music library.

## Focused commands

```sh
# Frontend logic and architecture checks
npm run test:frontend

# Frontend logic with Node's coverage report
npm run test:frontend:coverage

# Rust unit and filesystem integration tests
npm run test:rust

# Build and drive the real desktop app through its golden path
npm run test:e2e

# Rust static analysis with warnings treated as errors
npm run lint:rust
```

`npm test` and `npm run test:all` both run the frontend and Rust suites.

## Test layers

### Frontend behavior

`test/track-state.test.js` executes the pure state and editing logic. It covers selection, virtualization, dirty-state derivation, undo and redo, artwork ownership, filename editing, and text-paste behavior.

When frontend logic can be expressed without the DOM or Tauri, keep it in an importable module and test its observable inputs and outputs. `main.js` should primarily connect that logic to the desktop window.

### Frontend architecture checks

The other JavaScript test files currently inspect frontend source and configuration. These checks protect important integration decisions, but they do not prove that a user workflow succeeds. Prefer an executable behavior test for new logic. Retain a source-level assertion only when the source structure itself is the intended contract.

### Rust behavior and file safety

The Rust tests exercise filename portability, import coordination, artwork limits, thumbnail caching, staged saves, transaction rollback, and crash recovery.

Save tests construct small MP3-like files in a unique temporary directory. They verify both the ID3 result and the audio payload, then remove the entire directory when the test completes. New filesystem tests must follow the same isolation pattern.

### Desktop end-to-end behavior

`npm run test:e2e` builds Vauta with the test-only `e2e` Cargo feature, which replaces the single-instance plugin with an embedded WebDriver server. Default development and production builds do not register that server.

The runner creates isolated MP3s in the operating system's temporary directory, launches the real Tauri binary with each file, and interacts with the visible grid through WebDriver. The golden-path journey edits the title, artist, album, and filename; saves and verifies the resulting ID3 frames and unchanged audio hash; removes the clean row; then reopens the saved file and verifies the rendered values. The artwork journey drops a replacement image onto an existing cover, saves, verifies the embedded image and unchanged audio hash, then reopens the file and confirms the cover still renders. The history journey edits a title, drives undo and redo through keyboard shortcuts, confirms undo has not touched disk, then saves and reopens the redone value. The filename-conflict journey attempts an occupied name, verifies both MP3s remain intact, then corrects the name and saves successfully. The close-safety journey sends the app's intercepted exit request with an unsaved edit, verifies cancellation keeps the session alive, then confirms explicit discard exits without altering the file. The batch journey edits one field across three tracks, copies a supported single-row range, pastes it across two selected rows, saves all files, and verifies every tag and audio payload after reopening. App processes and temporary directories are cleaned up whether a test passes or fails.

Keep this suite small. It should cover complete high-value user journeys, while detailed edge cases stay in the faster frontend and Rust suites.

## Coverage boundaries

The frontend coverage command reports coverage for modules imported by the tests. At present that principally means `track-state.js`; it does not imply equivalent coverage of `main.js`.

Coverage is a diagnostic, not a target by itself. A high-value save failure or state transition should be tested even when it adds little to the percentage. Conversely, executing a line without asserting its outcome is not meaningful protection.

## Regression-test workflow

For a bug fix:

1. Add the smallest test that reproduces the failure.
2. Confirm the test fails for the expected reason.
3. Fix the behavior.
4. Run `npm run check`.

Keep tests deterministic. Wait for explicit results or events instead of arbitrary delays, and avoid shared files or state between tests.

## Current next steps

The initial desktop journey set is complete. Cross-platform native dialogs, clipboard behavior, file associations, and installers should next be exercised in a release checklist or platform test matrix.
