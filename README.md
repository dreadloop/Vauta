# Vauta

Vauta is a lightweight, local-first MP3 tag editor for personal music compilations. Edit titles, artists, albums, filenames, and cover art in a simple spreadsheet-like interface, then save changes directly to your files.

Vauta intentionally does **not** retrieve metadata automatically, identify tracks, or attempt enterprise-scale library management. It is for quickly tidying MP3s you already own and understand—not for replacing heavyweight automated tagging suites.

## Privacy

Vauta keeps your music and metadata on your computer. It has no account system, telemetry, analytics, cloud sync, or automated metadata lookup. The application does not upload your files or contact a metadata service.

## What it supports

- Opening individual MP3s or recursively importing folders with live status progress
- Opening associated MP3 files from Finder, Explorer, and Linux desktop environments
- Editing title, artist, album, filename, and front cover art
- Multi-cell editing, cross-platform desktop clipboard copy/paste, undo/redo, sorting, and drag-and-drop
- Replacing cover art with one front-cover image, or preserving existing artwork when cover art is not changed
- Per-file save results: failed files remain unchanged and successful files are reported separately

## Safety model

Before each save, Vauta creates and validates a sibling staging copy. Only after its tag write succeeds does it swap that staged file into place; the original is retained as a temporary rollback copy until the replacement succeeds. If Vauta cannot read an existing ID3 tag, it reports that file as an error instead of replacing its metadata with blank values.

## Development

Prerequisites: Node.js, Rust, and the platform prerequisites for [Tauri v2](https://v2.tauri.app/start/prerequisites/).

```sh
npm install
npm run dev
```

Create a distributable build with:

```sh
npm run build
```

## Scaling large libraries

The MVP imports folders in background batches and uses compact, operation-based undo records. The table still renders every loaded track, so very large libraries will eventually become slow or memory-hungry. Recommended future improvements, in order:

1. **Virtualize the table rows.** Render only visible rows plus a small buffer. This gives the largest responsiveness improvement, but complicates cell selection, keyboard navigation, and variable row measurements.
2. **Set explicit import and artwork limits.** Cap total tracks per import, encoded image bytes, and decoded image dimensions. This protects against accidental huge folders and decompression bombs, with the trade-off that unusually large legitimate imports/images need a clear user-facing error.

## License

Vauta is released under the [MIT License](LICENSE).
