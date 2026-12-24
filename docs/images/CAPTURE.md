# README image capture

How the README images were made, so they can be recaptured when the editor changes.

| File | Size | Shows |
| --- | --- | --- |
| `editor-light.png` | 2040x1060 | Twelve tracks in the light theme after a three-cell artist edit |
| `editor-dark.png` | 2040x1060 | The same state in the dark theme |
| `batch-edit.gif` | 1020x530, 12 fps | Selecting four artist cells, typing "The Paper Lanterns", and saving |

## Ground rules

- Use only the fixtures below and a scratch copy of the app with its own preferences. Never capture a personal library, history, or account.
- Capture only the app's window with `screencapture -x -o -l <window id>`, taking the ID from `CGWindowListCopyWindowInfo`. Never capture the full screen.
- Start with the screen unlocked and leave the mouse and keyboard alone while frames are taken. Notifications and other windows can appear in the capture.
- Launch the app in the foreground. A window started in the background can render blank.
- Captures are Display P3. Convert them to sRGB with `sips -m "/System/Library/ColorSync/Profiles/sRGB Profile.icc" <file>` before compressing.

## Fixtures

Twelve 25-second MP3s mixing pink noise and a sine tone (ffmpeg `anoisesrc` and `sine`, `libmp3lame` at 192k, ID3v2.3 tags) with attached JPEG covers. Render the covers from four simple SVGs (harbor, orbit, lantern, meadow).

| Album | Artist | Tracks |
| --- | --- | --- |
| Slow Water | paper lanterns, The Paper Lanterns, Paper Lanterns, The | 01 Harbor Lights, 02 low tide, 03 Ferry at Dawn, 04 Salt Air |
| Clockwork Garden | Brass Orbit | Escapement, Second Hand, Winding Down |
| Lantern Season | Mara Vale | Night Market, Paper Fire, Ember Street |
| Green Hours | Field Notes | Clover, Long Grass |

The inconsistent Slow Water artist spellings and the lowercase "low tide" are intentional. They give the batch edit something to fix.

## App

Build the test binary with `npm run build:e2e`. Launch `src-tauri/target/debug/vauta` with the fixture paths as arguments and the same environment `e2e/run.js` sets: `TAURI_WEBDRIVER_PORT` (a free port), `WDIO_EMBEDDED_SERVER=true`, and `VAUTA_E2E_APP_DATA_DIR` (a temporary folder).

Drive it with `WebDriverClient` from `e2e/webdriver-client.js`: `connect`, `activateWindow`, `waitForStartup`, `waitForText('#track-count', '12 tracks')`, then `setWindowRect(2040, 1060)`. At a width of 1000 CSS pixels or less, the toolbar drops the Revert, Copy, Paste, and Clear labels. Select cells with `selectCells` from `e2e/journey-helpers.js`. Set the theme by writing `vauta-theme` to `localStorage` and toggling the `dark` class.

The end-to-end session replaces the clipboard.

## Stills

Select the four Slow Water artist cells and type "The Paper Lanterns" so the status reads "Changed 3 cells.". Capture the window in the dark and light themes. Convert to sRGB and compress with `pngquant --quality 85-98`.

## Animation

Use the dark theme. Draw a 13x18 CSS pixel SVG pointer in the page, about the size of the real one, and move it a few pixels per frame. Set `pointer-events: none` on `html` and `body` so the real mouse cannot highlight a row. Make the same edit, glide to `#save-all`, press it, and wait for "Saved 3 tracks.". Convert the frames to sRGB, drop the first 8, and build with:

```sh
gifski --fps 12 --width 1020 --quality 90 -o batch-edit.gif frames/*.png
```

## Before committing

- Look at every still and a contact sheet of each animation (ffmpeg `tile` filter) for names, home-folder paths, notifications, other windows, and the real pointer.
- Run `exiftool` on each image and confirm it carries no EXIF, XMP, or tool metadata.
- Keep each animation under about 5 MB, and update the README alt text if the content changed.
