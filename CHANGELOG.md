# Changelog

Notable user-visible changes to Vauta. Entries for a release move here from
`Unreleased` when the version is prepared.

## Unreleased

## 1.4.6

See [Vauta 1.4.6](docs/releases/1.4.6.md) for download instructions. 1.4.5 was tagged but
never published, so its changes are listed here.

### Added

- Vauta has a Windows installer for 64-bit Windows 10 and 11. It adds Vauta to **Open
  with** and does not change which app opens your music.
- On Linux and Windows, copying one row with its Art cell also copies the cover, and an
  image file copied in the file manager pastes into Art cells, as on macOS.
- On Linux and Windows, the window title shows a dot while there are unsaved changes.
- On Linux and Windows, the title bar follows the theme chosen in Settings.
- **Ctrl+Y** also redoes on Linux and Windows.

### Changed

- In Settings, the key for the shortcuts sheet is next to **Shortcuts** instead of inside
  the **Show…** button.

### Fixed

- On macOS, choosing Quit from the Dock again right after cancelling the unsaved-changes
  prompt asks again. It sometimes did nothing.
- Saving works on drives that cannot refuse to replace a file while renaming, such as an
  NTFS drive on Linux, many network folders, and an exFAT drive on macOS. Saves there used
  to fail, and a failed save could leave songs under a hidden backup name. The fix is
  tested on NTFS, but not yet on a network folder or on an exFAT drive with a Mac.
- On Linux and Windows, signing out, restarting, or shutting down no longer discards
  unsaved edits without a warning. On Linux this needs a desktop that supports it, such as
  GNOME.
- On Linux desktops that use Wayland, the window no longer grows each time Vauta opens.
- On Linux, saving keeps the tags, ratings, and comments that a file manager stores with a
  file. On macOS, saving a FLAC file keeps its Finder tags.
- On Windows, **F5**, **Ctrl+P**, and other browser shortcuts no longer reload the window
  or open browser features.
- On Windows, messages show normal file paths without `\\?\` in front, and the file
  dialogs stay in front of the Vauta window.
- On Windows, Vauta notices when a file was swapped for another one of the same size and
  date, as it does on macOS and Linux.

## 1.4.4

See [Vauta 1.4.4](docs/releases/1.4.4.md) for download instructions.

### Added

- Vauta can be installed with Homebrew: `brew install --cask dreadloop/tap/vauta`.
- Vauta has Linux packages for 64-bit Intel and AMD computers: a `.deb` for Ubuntu
  22.04 or newer and Debian 12 or newer, and an `.rpm` for Fedora.

### Fixed

- On macOS, choosing Quit from the Dock menu, or logging out, restarting, or shutting
  down, no longer discards unsaved edits without asking. Vauta shows its usual prompt,
  and a logout, restart, or shutdown is cancelled so you can save first.

## 1.4.3

See [Vauta 1.4.3](docs/releases/1.4.3.md) for download instructions. 1.4.2 was tagged but
never published, so its changes are listed here.

### Changed

- The mounted macOS disk image has its own icon, a record with an eject badge, so it
  no longer looks like the app.
- The Zoom, Tag layout, and Find field menus line up with their fields and match
  Vauta's other menus, instead of using the system menu, which macOS drew over the
  field and off to the left.
- Messages always say cover art, not sometimes artwork, and instructions say image for
  the file you paste or drop.
- Changing a cover keeps the other images embedded in the file, such as a back cover.
  Clearing a cover still removes every image.

### Fixed

- Saving an MP3 that holds several images of the same type, such as booklet pages, keeps
  all of them instead of only the last. An MP3 with several front covers now shows the
  first one, as FLAC does.
- Saving an MP3 that holds several timed lyrics in the same language keeps all of them
  instead of only the last.
- Covers in M4A files that do not name their image format now show in the Art column.
- In the dark theme, dividers and button outlines in menus, Settings, and dialogs are
  as easy to see as in the light theme.
- The # and Art headings line up with the row numbers and covers below them.
- Unsaved rows keep the line under their row number.
- The outline around selected cells no longer has small gaps at the grid lines.
- The toolbar no longer shifts sideways for a moment each time you save.
- The keyboard shortcuts sheet shows every shortcut at the default window size.
- The formatter's **Ready** filter turns bold when selected, like the other filters.
- Pointing at a new filename in the formatter shows the full name when it is cut off.
- **Import details** opens at its title when it lists both skipped files and warnings.
- Tabbing into the track grid shows a focus ring, and the rings around the formatter's
  list and pattern field are drawn cleanly.
- Dragging files over the formatter no longer shows two messages on top of each other.
- Switching from the dark to the light theme at 80% zoom no longer leaves a dark line
  under the toolbar.
- The cover preview stays still when you step to a track with no artist or album.
- Find placeholders are easier to read, drop-down text has more room, open Comment and
  Lyrics editors have straight sides, dark Custom layout checkboxes show their ticks,
  and the Track Total heading is no longer cut off.
- The formatter's dialogs match the main window's width and Close button.
- **Remove cover art** and **Clear** are disabled when no selected track has a cover.
- With Reduce Motion turned on, menus and other parts of the main window no longer appear in
  their old position for a moment before moving.

## 1.4.1

See [Vauta 1.4.1](docs/releases/1.4.1.md) for download instructions.

### Added

- **Home**, **End**, **Page Up**, **Page Down**, and **Ctrl/Cmd+Arrow** move
  around the grid, and **Shift** with any of them extends the selection.

### Changed

- The save progress bar now moves while Vauta prepares the new files, which is
  most of a long save, instead of only at the end. Screen readers can read it.

### Fixed

- Pasting or typing Track # and Track Total together, or Disc # and Disc Total,
  now works when the cells start blank. Pasting a total beside a blank number is
  refused at once instead of failing when you save.
- **Escape** now closes the list of tracks that could not be saved and, on Windows
  and Linux, the Open dialog, as it does every other dialog.
- The last visible row is no longer cut off by a few pixels when you move down to it
  with the keyboard.
- Large counts in messages and dialogs are grouped, such as "Saved 12,000 tracks."

## 1.4.0

See [Vauta 1.4.0](docs/releases/1.4.0.md) for download instructions.

### Added

- **Settings > Row size** offers **Comfortable** rows, 44 pixels tall with
  36-pixel cover art, beside today's **Compact** rows.
- **Ctrl/Cmd+/** or **Settings > Shortcuts** opens a sheet of Vauta's keyboard
  shortcuts, labeled for your platform.
- **Space** on an Art cell previews its cover. In the preview, the arrow keys step
  through tracks, a caption names the title, artist, and album, and you can
  replace the cover by choosing, pasting, or dropping an image.

### Fixed

- While a save runs, keys typed no longer reach a focused field such as Find, and
  Open is unavailable until the save finishes.
- On Linux, the Vauta window keeps responding while a file or folder picker is
  open, and the picker opens over the window that asked for it.
- On Linux, an open Tools, Find options, or Settings menu is no longer covered by
  its button's tooltip.
- On Linux, opening Vauta without changing the window no longer overwrites the
  remembered window size and position.

### Changed

- The light and dark themes use neutral gray Graphite colors, and selected cells
  stand out more in the light theme.
- Load and recovery warnings use a redder orange than the amber unsaved-edit
  marks, and dark-theme Find highlights are a cleaner yellow.
- Saving no longer dims and blurs the window for a moment. **Save all** reads
  **Saving…** while a save runs, and the progress dialog appears only for a save
  that takes longer than half a second.

## 1.3.1

See [Vauta 1.3.1](docs/releases/1.3.1.md) for download instructions.

### Fixed

- A multi-cell edit's "Changed N cells" status no longer counts cells that already
  held the typed value.
- Toolbar labels no longer turn into icons about 14 pixels before the toolbar
  runs out of room.
- The Automatic Filename Formatter's disabled **Clear list** and **Refresh preview**
  buttons are as readable as other disabled buttons.

## 1.3.0

See [Vauta 1.3.0](docs/releases/1.3.0.md) for highlights and download instructions.

### Added

- On macOS, **Vauta > Settings…** and **Cmd+,** open or close Settings, including
  from the Automatic Filename Formatter window.
- Vauta reopens the editor window at its last size and position, and maximized
  if it was. A window last placed on a display that is no longer connected opens
  centered on the current display instead.
- Vauta edits 20 more tag fields in MP3, M4A, and FLAC files: Year, Track Total,
  Disc #, Disc Total, Composer, Conductor, Lyricist, Grouping, Comment, Lyrics,
  Compilation, BPM, Original Year, Label, Copyright, ISRC, and four sort fields.
- A Custom tag layout shows the columns you choose. It starts with the Apple Music
  columns; choose Custom in **Settings**, then **Custom layout → Edit…** to tick
  fields. Each change applies at once. Spotify and Apple Music are unchanged.
- Comment and Lyrics edit in a multi-line editor. Press Shift+Enter for a new line
  and Enter to save; a cell shows each line break as `↵`. They hold up to 262,144
  characters, four times the limit of other fields.
- Copying a cell with line breaks quotes it as spreadsheets do, so it pastes back
  as one cell. Multi-line text pasted into Comment or Lyrics cells stays one value.
- The Automatic Filename Formatter adds `{DiscNumber}` and `{Year}`.

### Changed

- The selected-cell count moved from the toolbar to the status bar, beside the
  track count, and now reads "N cells selected". It shows only while cells are
  selected, and it stays visible at every window size and zoom.
- The unsaved-tracks badge moved to the right end of the status bar, below
  Save all.
- When a file stores several Artist values, the Automatic Filename Formatter
  uses all of them, joined with `; `, instead of only the first.
- Settings no longer shows a hint under Tag layout.
- Opening Settings focuses the panel instead of the theme control, so no focus
  ring appears until you press Tab.
- Settings no longer has a close button. Press Escape, click Settings again, or
  click outside the panel to close it.
- With nothing open, Escape also removes focus from a toolbar button, such as
  Settings after its panel closes, so its focus ring no longer stays until you
  click elsewhere.

### Fixed

- Saving any change to an MP3 with an older ID3v2.3 or ID3v1 tag kept its year
  in the ID3v2.3 frame inside the ID3v2.4 tag Vauta writes, so some players
  showed no year. The year, with its day and time when stored, now moves to the
  ID3v2.4 frame, and so does Original Year.
- A field with several stored values, such as two FLAC `ARTIST` comments or a
  multi-value ID3 frame, now shows every value. Before, Vauta showed only the first
  FLAC value, or ID3 values run together, and editing the field replaced the
  hidden values without showing them. A FLAC value stored under two spellings of
  its key, such as `DATE` and `YEAR`, still shows once.
- A value with line breaks in a field other than Comment can no longer be
  flattened by opening it in the one-line cell editor.
- The Import details dialog stays centered in a narrow window at high zoom
  instead of overflowing to the right.
- The toolbar keeps its labels whenever they fit, at any window size and zoom.
  When space runs short, labels turn into icons in a fixed order (selection
  actions first, then Remove, Find, and Tools, then Open and Save all), and no
  control moves. Zooming in no longer drops labels early.
- At high zoom in a narrow window, the Find bar keeps every control on one
  centered row instead of wrapping Replace onto a second line.
- Clicking a setting's title no longer draws a focus ring around its drop-down.
- Choosing from a drop-down with the mouse no longer leaves a focus ring on it.
  The ring returns when you use the keyboard.
- Focus rings on Settings controls are no longer cut off at the panel's edge.
- The Settings panel opens directly under the Settings button, with the same gap
  as the Find and Tools menus.

## 1.2.0

See [Vauta 1.2.0](docs/releases/1.2.0.md) for highlights and download instructions.

### Added

- Double-click a column's edge, or press Enter on a focused edge, to fit the column
  to its widest value.
- Find marks the matched text inside each matching cell, and the current match's
  text is marked more strongly. Matching cells keep a lighter fill.
- While you type into one cell of a multi-cell selection, the other selected cells
  preview the typed text in gray italics until you press Enter or Escape.

### Changed

- Rows are more compact: about a third more tracks fit in the same window, and the
  Automatic Filename Formatter preview shows more files at once.
- Track, selection, and match counts group thousands, as in "10,000 tracks".
- The save error list grows with the window instead of stopping at a few lines.
- Buttons, dialogs, menus, and text sizes match between the main window and the
  Automatic Filename Formatter.
- Menus highlight the pointed-at or focused item with the accent fill, and the cell
  menu shows the Return shortcut next to Edit.
- The row-number gutter marks rows that hold a selected cell.
- A multi-cell edit says how many cells typing will change, and how many changed.
- A completed save shows a green mark in the status bar, and the save dialog shows
  motion until the first file finishes.
- Import details opens with Close focused; its button reads Close instead of OK.
- The header menu items read "Pin column" and "Unpin column".
- macOS shortcut labels list Shift before Command, as in ⇧⌘F.
- The close prompt opens with Save and close as the default button, so Enter saves
  and closes as in other macOS apps. Escape keeps editing, in this prompt and in the
  remove prompt.
- The remove prompt asks "Save changes before removing?" and its discard button reads
  "Remove without saving", matching the close prompt.
- The filename rename confirmation fills Cancel, its default button, instead of the
  rename action.
- A row whose save failed shows a warning in its row-number cell until it saves or
  its edits are reverted.
- The row-number gutter carries an amber bar on every row with unsaved edits.
- The save error dialog lists the failed files first and explains Save Vauta values
  below them.
- Import details show each filename first, with its folder on one line below.
- Long lists in the import and save error dialogs show a shadow where more items
  continue.
- A selected range shows one outline with faint lines between its cells.
- Disabled buttons are easier to read, and a disabled filled button drops its fill.
- With nothing selected, the toolbar reads "No selection" instead of "0 cells".
- The main window's minimum width is 960 points instead of 760, so Find and Tools keep
  their labels at every window size at 100% zoom.
- A file that was moved, renamed, or deleted outside Vauta now says how to recover:
  put it back where it was, then try again.
- While another window or app is in front, selections, sorted column headers, focus
  rings, and the filled default button turn gray and the toolbar dims slightly, as
  in other Mac apps. Find, unsaved, and error colors stay.
- The column headers cast a soft shadow onto the rows while the list is scrolled
  down.
- A partly failed save reads "Saved 2 tracks; 2 remain unsaved", and the save error
  dialog says "tracks" throughout.
- A completed save is confirmed with a green check and green text.
- An invalid filename pattern shows files as "No preview", replaces the filter
  counts with a dash, and turns off Refresh preview. A pattern with a missing brace
  is reported as a missing brace.
- Before a rename, the formatter's footer says only what will be skipped; the counts
  stay in the filters. Its Clear button reads "Clear list".
- Details disclosures use the app's chevron, and Quit Vauta on the recovery screen
  looks like a button.
- Settings explains what Tag layout changes.
- Importing large folders is faster. Each file's path is resolved once instead of
  twice; reading 20,000 tracks took about 18% less time on macOS APFS.

### Fixed

- Scrolling with a large selection, such as after Select All in a 10,000-track
  list, no longer stutters.
- Row numbers above 999 are shown in full instead of being cut off.
- The find count no longer cuts off "No matching fields".
- Open and Save all keep their labels at the minimum window width.
- The amber corner of an edited cell sits inside the selection outline instead of on it.
- A selected cell no longer shows a second, thicker focus ring after a save.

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
