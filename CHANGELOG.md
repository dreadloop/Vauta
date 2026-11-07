# Changelog

Notable user-visible changes to Vauta. Entries for a release move here from
`Unreleased` when the version is prepared.

## Unreleased

### Changed

- Importing large folders is faster. Each file's path is resolved once instead of
  twice; reading 20,000 tracks took about 18% less time on macOS APFS.

## 1.1.0

See [Vauta 1.1.0](docs/releases/1.1.0.md) for highlights and download instructions.

### Added

- Find can target empty fields, including fields that contain only whitespace, and
  fill one field or all matching fields as one undoable edit.
- Album Artist, Genre, and Track # fields in Automatic Filename Formatter patterns.
- On macOS, copying a row with its cover cell also copies the cover, and pasting
  sets the text and the cover on the selected rows in one undo step.
- The ContextMenu key and Shift+F10 open the cell menu for the selected cell.
- Arrow keys, Home, and End move through the Tools menu, and Home and End work in
  the Find menu.
- Right-click the Title or Filename header, or press the ContextMenu key or
  Shift+F10 on it, and choose Pin Column to keep that column at the grid's edge
  while the others scroll sideways.

### Changed

- Clearing or pasting artwork on more than 200 tracks at once asks before
  continuing without undo, and smaller changes show progress while the original
  covers are saved for undo.
- Choosing artwork with several cover cells selected applies it to all of them.
- Automatic Filename Formatter previews renames automatically, marks which files join
  the plan, allows removing rows, and confirms immediately before renaming.
- The Find toolbar button toggles the whole Find interface, and Close sits at the
  right edge.
- Find and Replace controls have borderless option fills, a field-independent
  placeholder, and replacement action icons.
- Toolbar and Find counts sit beside their controls, so neither shifts when a value
  changes.
- macOS window controls align with the toolbar and leave the left edge free in
  fullscreen.
- Refreshed editor and formatter visuals: consistent buttons, one outline per selected
  range, yellow Find matches, and Lucide icons in artwork placeholders and dialogs.
- Clearer user-facing copy and more concise error summaries with bounded details.
- The track grid is a single Tab stop. With nothing selected, an arrow key or
  **Enter** selects the first visible cell, and Tab past the last cell leaves the grid.
- Keyboard moves and Find navigation scroll sideways to show the target column.
- Row numbers, column headings, and menu shortcut hints meet WCAG AA contrast.
- The Track # column is wider by default, so its heading is no longer cut off.
- Cover thumbnails stay sharp at 150% zoom on high-resolution displays.
- The first Find search after an import is about three times faster on large
  libraries.
- Saving tags on large MP3 files is faster. Vauta writes the tag into the space the
  old tag used when it fits, so the audio is not rewritten. On a 64 MiB file, a
  title edit took about 5 ms instead of 40 ms on macOS APFS. Saved MP3 tags now end
  with zero padding that leaves room for later edits.

### Fixed

- Turning a column sort off no longer leaves its chevron showing on the header.
- An import rejected at the 50,000-track limit no longer removes save permission
  from a track that is already open.
- Saving an MP3 whose tag has an extended header or footer no longer leaves part of
  the old tag before the audio.
- Vauta no longer opens an MP3 whose ID3v2.3 tag has an extended header as if it
  had no tags, which let a save drop the existing tags. It now reports that the
  file cannot be read.
- macOS window controls stay aligned after the unsaved marker changes.
- Save and recovery outcomes stay accurate when part of a batch fails.
- An open Automatic Filename Formatter window follows Theme and system appearance
  changes.
- Pasting text that ends in a line break, as spreadsheets copy it, fills every
  selected cell instead of clearing a cell in the next row.
- Pressing Enter or Escape to confirm a Japanese, Chinese, or other input method
  conversion no longer commits the edit or runs Replace.
- On Windows, AltGr characters such as @ start typing into a cell.
- Long status messages show their full text on hover.
- Automatic Filename Formatter waits for an import to finish before renaming, so
  tracks still loading are not left pointing at moved files.
- Startup recovery of an interrupted save runs even if window styling or saved
  zoom fails to apply.
- On macOS, Vauta still starts, and shows startup recovery when needed, if
  native file-drop support fails to install.
- Cover art previews no longer show another file's artwork after two same-size
  files swap names.
- Automatic Filename Formatter no longer lists a rename for names that differ only
  in how accented characters are encoded.
- On Linux and Windows, opening a file whose name is not valid Unicode reports the
  file instead of crashing Vauta at launch.

## 1.0.0

First release. See [Vauta 1.0.0](docs/releases/1.0.0.md) for details.
