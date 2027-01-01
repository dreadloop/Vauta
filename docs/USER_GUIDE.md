# User guide

## What Vauta changes

Vauta writes the tag fields listed in [Fields](#fields), the file's name, and
front cover art. It leaves the audio payload alone. Fields and filenames in
the editing grid change on disk only when you save.

Save and closing the app include text you are still typing into a cell and wait for pending
clipboard or cover art edits to finish. Invalid text, such as a letter in Track # or
`May 1997` in Year, stays in the input so you can correct it or press Escape to cancel. A missing source file is reported
individually; other eligible changed tracks can still save.

If another application changes or replaces a file after it was opened or saved,
Vauta rejects that row's save and retains its pending edits. Other eligible rows
can still save. Choose **Save Vauta values** beside a failed file, or use the bulk
button for all eligible failures, to make Vauta's values authoritative. This writes
every field in [Fields](#fields) and the requested filename, including blank values
and fields hidden by your current layout. Cover art changes
only if you edited it in Vauta; otherwise Vauta keeps the current disk cover art and
refreshes its preview after saving. Audio and unrelated metadata remain preserved.

If the file changes again before or during a retry, Vauta stops and retains your
pending edits. A newly detected revision requires another explicit choice. Missing
read baselines and failures caused by missing sources, malformed metadata, or
filename conflicts do not get this action. Save and close or Save and remove completes its
original action when the affected files save successfully. Closing the error
dialog discards the retry choice and leaves unresolved edits in the grid.

To use the other application's values instead, keep a copy of any pending values
you want, remove the affected row, and reopen the file to read its current metadata.

Removing a row from Vauta does not delete the audio file. It only removes the track from
the current list. If the row has unsaved edits, Vauta asks whether to save them,
discard them, or cancel. If you reopen that file and later undo its removal,
Vauta keeps the already-open row and its current edits instead of creating a
duplicate; it reports how many restorations were skipped.

## Open music

### Recovery after an interrupted operation

If Vauta or the computer stops during the brief installation phase of a save or
automatic filename rename, Vauta checks its recovery records the next time it
starts. Recovery normally completes before the window appears.

If recovery cannot finish safely, Vauta still opens and shows a dedicated recovery
screen instead of the editor. Editing and imports pause until recovery succeeds.
Retrying recovery can restore or finish interrupted file changes. Use
**Retry recovery** after fixing a temporary filesystem problem, **Show recovery
files** to inspect Vauta's retained records, or **Copy details** when asking for
help. Files opened through the operating system remain queued and load
automatically after recovery succeeds. Vauta never discards or ignores an
unresolved recovery record automatically. If a save or rename cannot finish its
rollback during use, the same recovery screen appears while your current edits
remain in memory. Resolve recovery before continuing; quitting still requires
confirmation when those edits are unsaved.

On macOS, **Open** and **Cmd+O** go directly to one native picker that accepts
one or more MP3, M4A, or FLAC files, folders, or a mixture of them. On Windows and Linux,
**Open** and **Ctrl+O** show a compact choice between files and folders. The
empty screen provides those two choices directly. Folder imports include supported audio files in
nested folders. Folder scans ignore dot-prefixed entries and common OS metadata:
`Thumbs.db`, `ehthumbs.db`, `desktop.ini`, `__MACOSX`, and `@eaDir`. Name matching
is case-insensitive. A path that you select directly is still handled normally.

You can also:

- drag MP3, M4A, or FLAC files or folders into the window;
- open an associated MP3, M4A, or FLAC file from Finder, Explorer, or a Linux desktop; or
- launch Vauta with MP3, M4A, or FLAC files or folders as command-line arguments.

Repeated paths are ignored. Multiple import requests run in first-in, first-out
order. While an import is running, the status bar reports scan and load progress.
When an import finishes, its loaded count reflects new rows actually added to the
grid, not files that were merely examined or were already open.

Unreadable ID3, M4A, or FLAC metadata does not hide the file: Vauta adds the row, replaces
its row number with a warning symbol, and refuses to save it so existing metadata cannot be replaced with
blank values. If any item was not loaded or an audio file loaded with unreadable metadata,
**Show details…** opens a report for the most recent import. **Not loaded** lists
unsupported file types, repeated inputs, files already open in Vauta, and
inaccessible items with their reasons. **Loaded with warnings** lists unreadable
audio rows. Totals remain exact, while at most 100 file details are retained.

Error summaries show concise guidance. Expand **Details** beneath a reported file
to read the full diagnostic. For an error shown in the editor's status bar,
**Show details…** opens its diagnostic report when one is available. Length-limit
errors include the precise limit there. Hover a status message to read its full
text when the status bar truncates it.

Folder scans skip symbolic links and list them in import details with a reason.
Open a symlinked file directly to import its regular-file target. If a file/folder
picker selection contains a path that cannot be represented as Unicode, Vauta
reports the count and adds none of that selection; rename the affected path and
select again.

## Select and edit

Click a cell to select it. Drag across cells to select a rectangle; hold the
platform's additive-selection modifier to extend a selection. The default Spotify
layout orders Art, Title, Artist, Album, and Filename. The Apple Music layout
orders Art, Title, Artist, Album Artist, Album, Genre, Track #, and Filename.
The Custom layout shows the columns you choose; see
[List and appearance controls](#list-and-appearance-controls).
Use:

- **Enter**, double-click, typing, or the context menu to edit a text cell. With
  several cells selected, the edit applies to all of them, and the other selected
  cells preview the typed text in gray italics until you press **Enter** or **Escape**;
- arrow keys to move between cells, or **Shift+Arrow** to extend the selection.
  With nothing selected, the first arrow key or **Enter** selects the first
  visible cell once the grid has focus;
- **Ctrl/Cmd+Arrow** to move to the edge of the grid, **Home** and **End** to move
  to the start or end of the row, **Ctrl/Cmd+Home** and **Ctrl/Cmd+End** to move to
  the first or last cell, and **Page Up** and **Page Down** to move by a page. Hold
  **Shift** with any of them to extend the selection. With nothing selected, **Home**,
  **End**, and the Page keys only scroll the grid;
- **Tab** and **Shift+Tab** to move to the next or previous cell. At the last cell,
  **Tab** moves focus to the next control, and **Shift+Tab** at the first cell moves
  it to the previous control;
- the **Menu** key or **Shift+F10** to open the context menu for the active cell;
- **Space** on an Art cell to preview its cover; see [Cover art](#cover-art);
- **Delete** or **Backspace** to clear selected editable cells;
- **Escape** to clear selection from the grid or toolbar;
- **Ctrl/Cmd+F** to find track values;
- **Ctrl/Cmd+Shift+F** to find and replace track values;
- **Ctrl/Cmd+A** to select all editable cells;
- **Ctrl/Cmd+R** to revert selected cells to their latest saved values;
- **Ctrl/Cmd+Z** and **Ctrl/Cmd+Shift+Z** to undo and redo, or **Ctrl+Y** to redo on
  Windows and Linux;
- **Cmd+,** on macOS to open or close Settings;
- **Ctrl/Cmd+/** to open or close the keyboard shortcuts sheet; and
- a column-heading button to cycle ascending, descending, and original import
  order. Hovering over or focusing a sortable heading reveals its upward arrow.
  The active heading is highlighted and shows the current direction; focus the
  button and press **Enter** or **Space** to sort without a mouse. Sorting clears
  the current selection.

Escape first cancels an active cell edit or dismisses an open menu, panel, Find
bar, or dialog, preserving the selection. Press it again to clear selection.
That second press also removes focus from a toolbar button, such as the one whose
menu or panel you just closed.
Clearing selection leaves values, unsaved changes, and undo history intact.
Escape never exits the main editor's fullscreen mode, even with no selection;
use the normal window fullscreen controls instead.

The primary toolbar remains fixed: Open and Remove are at the left; Revert,
Copy, Paste, Clear, and clear selection remain in the center; and Undo, Redo,
Find, Tools, Save, and Settings remain at the right. Selection actions stay
visible even when no cells are selected and are enabled only when the corresponding action is
available, and opening Find does not hide them. Revert restores only the selected
values that differ from their latest successful save. It is recorded as one
action, so the entire revert can itself be undone. While cells are selected, the
status bar shows how many, such as "12 cells selected", beside the track count.

On macOS, the window controls share the toolbar row. Open moves to the left edge
in fullscreen and moves back beside the window controls when fullscreen ends.

Changes apply to the tracks identified when the action began, even if sorting or
background imports change the visible row order.

The toolbar and cell context menu also expose Copy and Paste. Right-clicking a
cell already inside a multi-cell selection preserves the selection; right-clicking
outside it selects only that cell. Selection-level context actions then apply to
the preserved selection: reverting restores the selected fields from disk,
clearing affects the selected fields, while removing from the list affects every
track represented by the selected cells.

The filename cell displays only the stem. Vauta keeps the original audio format and
does not allow changing between `.mp3`, `.m4a`, and `.flac`; a case-only extension
change is allowed.

### Fields

Vauta edits these fields. Spotify and Apple Music show some of them; Custom can
show any of them.

| Group | Fields |
| --- | --- |
| Always shown | Title (and Art and Filename) |
| General | Artist, Album Artist, Album, Genre, Year, Grouping, Comment, Lyrics, Compilation |
| Numbering | Track #, Track Total, Disc #, Disc Total, BPM |
| Credits | Composer, Conductor, Lyricist |
| Release | Original Year, Label, Copyright, ISRC |
| Sorting | Title Sort, Artist Sort, Album Sort, Album Artist Sort |

Vauta leaves out fields that other software writes for itself, such as ReplayGain,
MusicBrainz IDs, ratings, and play counts, because editing them by hand corrupts
them. Lyrics means unsynchronized lyrics; timed lyrics, such as an MP3's `SYLT`
frame, are left untouched. Vauta keeps every field it does not edit unchanged
when it saves.

- **Text is saved as typed.** Every text field, including Artist and Genre, is
  saved as one value exactly as you type it. For several artists, write them the
  way you want them shown, such as `Artist A, Artist B`. Spotify and Apple Music
  show only the first of several separately stored values, so one value displays
  everywhere. If a file already stores several values, Vauta shows them all,
  joined with `; `, and keeps them until you edit that field; saving the field
  then writes one value.
- **Numbers.** Track #, Track Total, Disc #, Disc Total, and BPM are blank or a
  positive whole number up to 4,294,967,295 (65,535 for M4A, a limit of the
  container format). Typing `0` clears the field. A number of `0` read from a file
  is the format's "unset" sentinel and is shown blank, so it never blocks saving
  unrelated edits.
- **Totals.** A total needs its number. Changing Track # or Disc # keeps the
  existing total, and clearing it clears its total too. A total that a file stores
  without a number is shown and kept until you change it. FLAC reads
  `TRACKNUMBER` and `DISCNUMBER` written as either a number or `number/total`, and
  totals stored in `TRACKTOTAL`, `TOTALTRACKS`, `DISCTOTAL`, or `TOTALDISCS`.
- **Year and Original Year.** Enter a year such as `1997`, or a date such as
  `1997-05` or `1997-05-12`. A date already in the file, such as iTunes's
  `1997-05-12T07:00:00Z`, is shown and kept as written until you change it. An
  older MP3 tag's year, with its day and time when stored, is saved in the frame
  newer players read, even when you edit a different field.
- **Comment and Lyrics.** An MP3 can store a comment, and lyrics, per language.
  Vauta shows them all, joined with `; `, and saving a changed field replaces them
  with one. FLAC Lyrics also reads `UNSYNCEDLYRICS` when `LYRICS` is empty.
- **Compilation.** Shows `Yes` or blank. Typing `yes`, `y`, `true`, `1`, or `x`
  sets it; `no`, `n`, `false`, `0`, or a blank value clears it.
- **Line breaks.** In Comment and Lyrics, **Shift+Enter** starts a new line, and
  **Enter** saves, as in other cells. The editor starts one line tall and grows over
  the rows below as you add lines, up to 8 lines for Comment and 15 for Lyrics
  before it scrolls. A cell shows each line break as
  `↵`. Other fields edit one line of text. A value with line breaks in another
  field cannot be opened for editing, so Vauta never joins its lines by accident;
  typing over it, Paste, Clear, and Replace still work.

A value that came from the file is always accepted back unchanged, so reverting a
field or saving another edit never fails because of the file's own value.

## Automatic Filename Formatter

Choose **Tools → Automatic Filename Formatter…** from Vauta's toolbar to open
its independent window, or focus it if it is already open. The formatter never
changes metadata or audio data.

Use the file toolbar to add MP3, M4A, or FLAC files or folders, drop audio files or
folders, or choose **Use files open in Vauta**. Folder scans include supported
audio files in subfolders and skip the same hidden entries and OS metadata as
editor imports. **Preview filenames** updates automatically after files are added
or dropped. Changing the filename pattern updates the preview after a short pause.

Open tracks remain usable in the editing grid. After a successful rename, Vauta
updates their disk paths and latest saved filename baselines. An unsaved filename
edit in the grid is preserved and remains dirty against the new on-disk filename.
The formatter reads metadata currently saved in each file, so save pending tag
edits first if you want them used in the filename.

The full-width **Filename pattern** field defaults to `{Artist} - {Title}`. The
Artist, Title, Album, Album Artist, Genre, Track #, Disc #, and Year buttons insert
fields at the current cursor or replace selected pattern text. Every field is
available whichever editor layout you use. A complete sample filename, such as
`Example Artist - Example Title.mp3`, appears below the field. Literal text can
appear between fields; use `{{` or `}}` for a literal brace. Each tag used in the
pattern needs a non-empty value saved on disk for a file to be eligible. Unused
tags can be blank. Album Artist must have its own value; Artist is not used as a
substitute. `{TrackNumber}` uses at least two digits, such as `01`, `12`, or `123`,
without a track total. Missing or zero track numbers count as empty.
`{DiscNumber}` uses the disc number as stored, such as `1`. `{Year}` uses the year
of a date, so `1997-05-12` becomes `1997`. Other fields appear as the grid shows
them.

For example, `{TrackNumber} - {Title}` produces `01 - Example Title.mp3`, and
`{AlbumArtist} - {Album} - {TrackNumber} - {Title}` includes the album details.
`{Album} ({Year}) - {DiscNumber}-{TrackNumber} {Title}` produces
`Example Album (1997) - 1-01 Example Title.mp3`. If the pattern is invalid, such as
`{Composer}` or an unclosed brace, the reason replaces the example after you pause typing. Files
show No preview until the pattern is fixed, the filter counts show a dash, and
**Refresh preview** is unavailable.

The preview lists **Status**, **Current filename**, and **New filename**, with
Ready, Unchanged, and Problem statuses. A file whose name already matches the new
name is Unchanged, even if the two names differ only in how accented characters
are encoded; the formatter never renames a file only to change that encoding.
Problem reasons appear separately below
the filename; **Details** opens the full diagnostic. Generated filenames remove
control characters and `/ \ < > : " | ? *`, then trim surrounding whitespace and
dots. Files remain unchanged when a required tag is empty, the generated name is
empty, reserved, or too long, a portable filename conflict exists, the tags are
unreadable, or the source changes after preview.

Each row has **Remove from preview**, also available in its context menu. This
removes the file from this window without deleting it from disk. Removed files
stay removed when the pattern changes. You can add files or edit the pattern
while the preview updates. **Rename _n_ files** remains disabled while the preview
is out of date, and its label reads **Updating preview…** during the update.
**Refresh preview** reads the saved tags of every listed file again. Use it after
saving tag changes in Vauta or changing files on disk.

Choose **Rename _n_ files** to open the confirmation **Rename _n_ files?** with
the warning **This changes filenames on disk. Vauta cannot undo these changes.**
Cancel is the default button and has initial focus. **Cancel** or Escape returns to the preview without
renaming anything. Only confirming starts the rename. Vauta does not rename while an import is
still running; it reports "Finish importing before renaming files." Wait for the
import to finish, then try again. Vauta revalidates the
previewed files and commits the remaining eligible set as one recoverable
transaction.

The results remain visible and distinguish Renamed, Unchanged, and Problem files.
The formatter updates its own source paths after successful renames. When some
files were not renamed, **Retry problem files** narrows the list to those files
and refreshes their preview; it never starts a rename automatically. Review the
new preview and confirm again to rename them.

### Find tracks

Use **Find** or **Ctrl/Cmd+F** to search the complete current list in every
visible column except Art, using the displayed filename. Hidden columns are not
searched. The chevron beside Find opens Find or Find
and Replace directly; **Ctrl/Cmd+Shift+F** also opens Replace. Matching is literal;
characters such as `.` or `*` are not treated as patterns. Matching is
case-insensitive by default.
Enter a query in **Find text**. Turn on **Match case** (`Aa`) when capitalization
must match exactly, and use the field
menu to limit either operation to a visible metadata field or Filename. Cover art and
hidden folder paths are not searched.

Turn on **Empty** to find fields with no value, including fields that contain only
whitespace. Empty mode disables the text field and Match case but keeps the query
for when Empty is turned off. Filename is unavailable because a saved track always
has a name. The counter shows the empty fields in the chosen scope. To fill them,
choose one field, turn on Replace, enter the text in **Fill text**, then use
**Fill and next** or **Fill all**. Filling all matching fields is one undoable
edit. The text is inserted exactly as typed, except that it follows the field's
rules in [Fields](#fields), and a value that would leave the field empty, such as
`0` in Track #, is refused. Filled values stay unsaved until **Save all** is used.

Press **Enter** or **Shift+Enter** to move to the next or previous match. Search
wraps at either end. Click **Find** again, use the close button at the far right,
or press **Escape** to close the interface, including Replace. The search query is
kept for reopening; **Ctrl/Cmd+F** opens or refocuses Find. The result counter, just left
of the search field, shows the current match and total. Finding fills matching cells with a light yellow and
marks the matched text inside them, every occurrence, following **Match case**. The
current match has a ring and a stronger mark. A cell whose match is hidden by its
ellipsis still shows the fill. Empty-field matches have no text to mark, so they keep
a full yellow fill. Find reveals the current match without
replacing an existing multi-cell selection. On a long list, the current result is
centered vertically so it is not obscured by the status bar, and **Enter** or
**Shift+Enter** also scrolls sideways to a match in a column that is off-screen. Results follow edits,
sorting, incremental imports, undo/redo, and removal using each track's stable
session identity.

If an edit makes the current cell stop matching, Vauta updates the match count but
keeps that cell and the viewport in place. The counter shows the number of
remaining matches without marking another one current. The next **Enter** or
**Shift+Enter** resumes after or before the edited cell.

The **Replace** button shows or hides the replacement row. Its background stays
highlighted while the row is open.

Find and replace works in matching fields rather than individual highlighted text
occurrences. **Replace and next** replaces every non-overlapping occurrence in the
current field and moves to the next matching field. **Replace all** replaces every
occurrence in all matching fields within the chosen field scope without moving the
viewport. Replacement text is inserted exactly as typed, including its
capitalization, and may be empty. Filename replacement changes only the displayed
stem and preserves the existing audio extension. The replacement field is
cleared when Replace is hidden or the Find surface is closed.

Each Replace action is one unsaved, undoable edit. If a prepared replacement is
too large for Vauta's 32 MiB replacement-undo budget, Vauta applies nothing and
asks whether to cancel or continue without undo. Continuing clears the existing
undo and redo history so later undo commands cannot skip past the replacement.
Files are still unchanged until **Save all** is used.

### Batch editing

Editing a text cell while several compatible cells are selected applies the value
to the selection. **Clear** clears every selected editable field. In the
context menu, this action is called **Clear value**, **Clear selected values**, or
**Remove cover art**, according to the selection. Filename cells cannot be
cleared.

Clearing, pasting, or choosing images on cells that already have cover art
keeps the originals so Undo can restore them. Clear, Paste, and multi-track picker
changes show **Preparing original cover art (n of N)…** in the status bar while
Vauta saves the originals. For more than 200 tracks, Vauta asks **Clear cover art on
N tracks without undo?** or **Replace cover art on N tracks without undo?** before
changing anything. Cancel changes nothing. Continuing applies the whole action,
including any text cells you selected with it, and clears the undo and redo
history. Files are still unchanged until **Save all** is used.

Text copy uses tab-separated columns. Copy is intentionally limited to a selection
within one row. Copy and Paste are available from the toolbar, the cell context
menu, and **Ctrl/Cmd+C** or **Ctrl/Cmd+V**. Paste behavior is spreadsheet-like:

- one pasted value fills every selected editable cell;
- one pasted row repeats across each selected row; and
- multiple pasted rows start at the selection's upper-left cell and stop at the
  grid boundary.

A single trailing line terminator is ignored, since spreadsheet and text-editor
copies usually include one. Art cells are skipped during text paste.

A copied cell that contains a line break, a tab, or a leading quote is wrapped in
quotes, with its own quotes doubled, as spreadsheets do. Pasting reads it back as
one cell, so multi-line lyrics or comments paste into one cell rather than across
rows. Quotes around plain text, as in `"Heroes"`, stay part of the value. Text with
line breaks but no tabs, such as lyrics copied from a web page, pastes as one value
when every selected cell is Comment or Lyrics.

Copying one row with its Art cell and other cells selected also copies
the cover. Pasting that copy onto selected Art cells in other rows sets their
covers along with the text, as one undo step. Art cells you leave unselected keep
their covers. The cover is pasted only while the clipboard still holds that copy;
after another app or a later copy replaces it, Paste fills
text only. Pasting onto selected Art cells alone also sets the cover and fills the
cells to their right from the copied text, as any paste fills from its first cell.

Clipboard text is limited to 4 MiB and 250,000 tab-separated cells.
Each editable text field is limited to 65,536 characters (UTF-16 code units),
and Comment and Lyrics to 262,144. A file with a longer value loads as unreadable
metadata, and **Loaded with warnings** names the field.
The session also has a 128 MiB text budget. An oversized paste or replacement
applies no changes. Over-budget imports appear in the import details.
Removing tracks frees their text reservations; shrinking an edited field keeps
its reservation while the track remains open, so undo and save completion remain
safe. A rejected undo or redo keeps its action available for retry after removing
other tracks.

### Revert to saved

Select one or more cells and use **Revert**, **Ctrl/Cmd+R**, or **Revert to saved**
in the cell context menu. Clean selected cells are ignored. Text, filename, and
cover-art values return to the baseline established by the latest successful
save; if a track has not been saved during this session, its imported values are
the baseline. Saving therefore establishes a new value for future reverts.

Saved cover art is restored from the audio file on disk. Vauta does not depend on an old
temporary cover art file still being available.

## Cover art

Double-click an Art cell, or select it and press **Enter**, to choose a BMP, PNG, JPEG,
or WebP image. When several Art cells are selected, the chosen image applies to
all of them. The cell context menu's **Edit** action opens the same picker. You can
also drop an image onto an Art cell or paste an image into one or more selected
Art cells.
While you drag a local BMP, PNG, JPEG, or WebP file over the grid, a green ring and
soft glow mark the Art cell that would receive it. This differs from the blue
selection box and leaves your selection unchanged. The cell under the pointer at
release receives the first supported image in the drop. The highlight marks the
destination; Vauta still validates the image before replacing cover art.
Vauta normalizes user-supplied images to JPEG and resizes them if necessary.

Press **Space** on an Art cell to preview its cover at full size. You can also
right-click an Art cell, or press the **Menu** key or **Shift+F10** on it, and
choose **Preview** or **Save cover art…**.

In the preview:

- **Space** or **Escape** closes it, and so does a click outside the cover.
- The arrow keys, or the arrows beside the cover, step to the previous or next
  track. ↑ and ← go back; ↓ and → go forward. The grid selection follows.
- The caption shows the track's title, artist, and album. A track without art
  shows **No cover art** instead of being skipped.
- **Replace cover art…** (the picture button), **Choose image…** on an empty
  cover, **Ctrl/Cmd+V**, or dropping an image anywhere on the window replaces the
  previewed track's cover only. The change is unsaved and can be undone, and
  **Ctrl/Cmd+Z** and **Shift+Ctrl/Cmd+Z** work while the preview stays open.
- The download button opens a native Save dialog for the current full-quality
  cover art.

Select
exactly one Art cell and use Copy or **Ctrl/Cmd+C** to copy its image to the
system clipboard. Select one or more Art cells and use Paste or **Ctrl/Cmd+V**
to paste the clipboard image. You can also copy one BMP, PNG, JPEG, or
WebP file in Finder, File Explorer, or a Linux file manager and paste it into the
selected Art cells. Vauta reads the image file rather than its icon. Multiple-file copies are rejected.
If you never change a track's cover art, all existing embedded images are preserved.
Changing the cover replaces the image shown in the Art cell and any other front
cover. Other embedded images, such as a back cover or booklet pages, stay in the file.
Clearing an Art cell removes every embedded image from that file when saved.

## Save and close

The **Save all** button or **Ctrl/Cmd+S** writes only dirty tracks. Its label
reads **Saving…** while a save runs and **Save all** otherwise. The button turns blue while any track has unsaved changes, and the
status bar shows how many tracks those are. Changed cells also carry an amber
corner earmark. On macOS, the red window close button also shows the native
unsaved-change dot while any track is dirty. On Windows and Linux, the window title
shows a dot instead. Saving, undoing, or reverting all
changes clears it; failed or partially saved edits keep it visible.
Vauta ignores clicks and edits while a save runs. A save that is still running
after half a second shows a progress dialog that counts tracks as Vauta prepares their new files, then as
it replaces the originals. Preparation failures are shown per
file. If a failure occurs after a multi-file installation starts, Vauta rolls that
prepared batch back.

Save and Revert are temporarily disabled while Save waits for pending clipboard
or cover art edits to finish.

An empty filename shows **Filename cannot be empty.** A whitespace-only or dot-only
filename shows **Filename cannot contain only spaces or periods.** The input stays
available for correction; paste and Find/Replace also reject these names.

Filename rules are deliberately portable. A filename must:

- be a non-empty `.mp3`, `.m4a`, or `.flac` name no longer than 255 UTF-8 bytes or UTF-16 code units;
- have no leading/trailing whitespace, trailing space/dot, control character, or
  `/ \ < > : " | ? *`; and
- not use a Windows device name such as `CON`, `AUX`, `COM1`, or `LPT1`.

Vauta also rejects duplicate target names and existing destination files using
Unicode-normalized, case-folded comparisons. Filename swaps among files in the
same save batch are supported.

Closing with unsaved changes offers **Save and close**, **Close without saving**,
and **Continue editing**. **Save and close** is the default button and receives
initial keyboard focus, so pressing Enter saves and then closes. Escape or
**Continue editing** dismisses the prompt and keeps the unsaved edits in the editor.
On macOS, the same prompt appears when you choose Quit from the Dock menu or another
app asks Vauta to quit. If you log out, restart, or shut down with unsaved changes,
Vauta cancels it and shows the prompt. Start it again once you have saved or discarded
the changes.
On Windows, signing out, restarting, or shutting down with unsaved changes stops on a
screen that names Vauta. Choose **Cancel** there to go back to the prompt. On Linux,
desktops such as GNOME list Vauta as having unsaved changes before they end the
session. Other desktops may close it without a warning.
A close request received during a save or automatic filename
transaction waits for it to finish and surfaces any errors before asking again.

## List and appearance controls

- **Remove** removes selected tracks from the current list, never from
  disk. The context menu states the number of affected tracks when several rows
  are represented by the selection.
- **Tools → Remove unchanged tracks** removes all tracks that have no unsaved changes.
- The Art column stays at the fixed preview width. Drag the borders after Row number or
  any visible metadata column other than Filename to resize it; use Left/Right while a border
  is keyboard-focused for 10-pixel steps, or hold Shift for 1-pixel steps.
  Double-click a border, or press **Enter** while it is focused, to fit the column to
  its widest value in the whole list, up to 600 pixels.
  Filename automatically takes the remaining room. It stops shrinking at its
  minimum width, after which the grid scrolls horizontally. Adjustable
  widths are saved locally.
- Right-click the **Title** or **Filename** header, or press the **Menu** key or
  **Shift+F10** while its sort button has focus, and choose **Pin column** to keep
  that column at the edge of the grid while the others scroll sideways. Title stays
  at the left edge and Filename at the right edge. Only one column is pinned at a
  time, so pinning one unpins the other. A pinned header shows a pin icon at its right edge. Choose
  **Unpin column** from the same menu to undo it. The pinned column is saved locally
  and used in every tag layout. When the pinned column is within 110 pixels of the
  grid's width, it scrolls with the others until the window is wider.
- Open **Settings** from the gear at the right edge of the toolbar, or with
  **Vauta > Settings…** or **Cmd+,** on macOS, to choose the
  **Auto**, **Light**, or **Dark** theme, the **Compact** or **Comfortable** row
  size, **Zoom**, and the **Spotify**, **Apple Music**, or **Custom** tag layout. Auto follows the operating system's appearance as it changes.
  The title bar uses the same theme.
  Compact rows are 32 pixels tall with 24-pixel cover art; Comfortable rows are
  44 pixels tall with 36-pixel cover art and keep the top visible row in place
  when you switch.
- Custom starts with the Apple Music columns. While Custom is active, Settings
  shows **Custom layout → Edit…**, which opens a checklist of every field in
  [Fields](#fields). Each checkbox shows or hides its column at once; press
  **Done** or **Escape** when finished. Art, Title, and Filename are always shown,
  and columns keep a fixed order.
- **Shortcuts → Show…** in Settings, or **Ctrl/Cmd+/**, opens a sheet of Vauta's
  keyboard shortcuts, labeled for your platform. Standard window and app commands
  such as Quit or Minimize keep their usual keys and are not listed. Some keyboards need Shift to type
  /; Vauta accepts that combination too. **Escape**, **Ctrl/Cmd+/**, the close
  button, or a click outside the sheet closes it.
  Switching layouts preserves hidden unsaved
  edits, which still count as unsaved and are included in Save all. A layout switch
  first commits active input; invalid input stays available and holds the current layout.
  The saved theme,
  row size, tag layout, Custom layout columns, and column widths live in the desktop webview's local storage. Music
  metadata does not.
- Vauta reopens the editor window at the size and position it had when you last
  moved or resized it, and maximized if it was. If that position is on a display
  that is no longer connected, the window opens centered on the current display.
  Full screen is not remembered.

## Zoom

Settings includes a **Zoom** dropdown from **80% to 150%** in 10% steps,
with **100%** as the default. The editor and the Automatic Filename Formatter window share
one zoom level, including when the formatter is reopened. Zoom is remembered
across app restarts in `zoom-preference.json` in Vauta's application-data directory.
A preference-write failure leaves the current zoom applied and reports that it
could not be remembered.

Use **Cmd−**, **Cmd=** (or **Cmd+**), and **Cmd0** on macOS; use **Ctrl−**,
**Ctrl=** (or **Ctrl+**), and **Ctrl0** on Windows/Linux. These decrease zoom,
increase zoom, and restore Actual Size (100%). macOS also exposes the actions in
**View**, alongside Full Screen. If that menu is unavailable, Settings and the same
keyboard shortcuts continue to work. Zooming with a shortcut preserves the active edit.
At larger zoom levels, the grid can scroll horizontally and the formatter's page
can scroll to keep its controls reachable.

## Privacy

Vauta has no application accounts, telemetry, analytics, cloud synchronization,
or metadata lookup. Music and cover art processing happens locally. The build tool
and package manager may access their normal registries during installation or
builds; that is separate from the packaged app's product behavior.
