# dx.cap

A small Windows app for two jobs: **cut a clip** and **shrink it to a target size** (Discord's 10/20/50/500 MB limits, or any custom size).

## What it can do

- **Trim** clips with one or several cuts, joined into one file, lossless or frame-exact.
- **Shrink to a target size** (Discord 10/20/50/500 MB or custom), with GPU encoding where available.
- **Join clips**: splice several clips (each with its own cuts) into one file with the Join button, scaled to the first clip's size.
- **Batch**: open several clips as tabs and export them all in one go.
- **Normalize audio**, take full-res snapshots, copy the result to the clipboard, optionally delete the original.
- **Clip library** with thumbnails, browsing of your clip folder, renaming and Recycle Bin delete.
- **Built-in viewers** for images, audio (with playlist) and video, and a small **text editor** (modelled on Notepad).
- **Screenshots** (full screen, region or window) with a small annotation editor.
- **Screen recording**: press Start recording (or Alt+F9), press it again to stop. Pause, desktop and microphone tracks, 720p to native at 30, 60 or 120 fps.
- **Region recording** of any screen area with desktop audio.
- **Instant replay**: a background buffer you save with a hotkey, game-only video and audio, lives in the tray.
- **Explorer integration**: "Open with" and "Edit with dx.cap" in the right-click menu.
- **In-app updates**: checks for a new release on start (can be turned off in Settings), then downloads, installs and restarts.

Windows only. Details below.

## Use it

1. Drop a video on the window (or Ctrl+O), or pick one from the **Clips** panel on the start screen. Choose your clip folder there once, and every video in it and its subfolders shows up with a thumbnail, newest first. Thumbnails are cached in `%TEMP%\cliptrim-thumbs`.
2. Set the start and end: drag the handles, or press **I** / **O** at the playhead. Want several parts joined into one file? Press **A** (or the **+** button) to add another cut at the playhead. Click a cut to edit it, grab the edge of any cut to resize it, and right-click a cut to remove it, keep only it, or reset to the whole clip. Playback skips the gaps.
3. Pick a max size, or **Original** to keep full quality.
4. **Several clips?** Drop more videos, click the pinned **Library** tab to go back to your clip library and pick more (select several with Ctrl/Shift-click and press Enter or right-click → Open to open them all as tabs), or use Ctrl+O with several files selected. Each clip keeps its own cuts, name, size and options; each clip is a tab above the preview; click one to switch (Ctrl+Tab cycles). As soon as the list holds more than one clip the **Export** button becomes **Export all**: the clips export one after another ("2 of 5" in the progress bar) while you keep editing the waiting ones. Right-click a clip to export only that one. Videos and screenshots share one tab row (drag tabs to reorder); each screenshot tab keeps its own undo history.
5. **Export.** The result is saved next to the source as `name_clip.mp4`. Click the name in the status bar (or press **F2**) to choose another one; after the export, **Rename** changes it again. In the clip library, right-click a clip (or hover it and press **F2**) to rename the file.

| Key | Action |
|---|---|
| Space | Play / pause |
| I / O | Set start / end at playhead |
| ← / → | Step one frame (Shift: one second) |
| ↑ / ↓, M | Preview volume, mute |
| S | Snapshot: save the current frame as a full-res PNG from the original |
| A | Add a cut at the playhead |
| J | Join other clips onto this one |
| Ctrl+← / → | Previous / next keyframe (← / → step one frame) |
| Del | Remove the active cut |
| Tab / Shift+Tab | Next / previous cut |
| Ctrl+Z | Undo the last cut change |
| F2 | Rename the export |
| Home / End | Jump to start / end of the active cut |
| Ctrl+Enter | Export (all clips in the list) |
| Ctrl+Tab | Next clip (or screenshot) tab; Shift for previous |

Options: **Normalize audio** evens out loudness (-14 LUFS, only the audio is re-encoded); the preview is adjusted to roughly match, so you hear about what you'll get. **Delete original** moves the source to the Recycle Bin after a successful export and swaps the exported clip into its place in the list.

## What it does under the hood

- **Original / already small enough:** lossless cut (stream copy). Instant, no quality loss, but the start snaps to the nearest keyframe. Tick **Exact cut** to re-encode for a frame-accurate cut.
- **Target size:** two-pass H.264 encode at the bitrate that fits the size, with a ~4% safety margin. When the bitrate is low it lowers resolution (1080p → 720p → 480p → 360p) and caps 60 fps to 30 fps so it still looks clean. If the result overshoots, it re-runs once at a lower bitrate.
- Files the built-in player can't preview (HEVC, some MKV/AVI) get a quick low-res preview copy. Exports always use the original.
- **Several cuts:** a lossless export copies each cut and joins them without re-encoding (each cut starts at the keyframe before it, so a join can repeat a few frames). **Exact cut** or a size target re-encodes everything in one go with frame-accurate joins, and the size target uses the total length of all cuts.
- Output is H.264 + AAC MP4, which plays inline on Discord.
- **GPU encoding** (NVIDIA NVENC, AMD AMF or Intel QuickSync, detected automatically) is much faster; target-size encodes then run single-pass with an overshoot retry.
- **Copy file when done** puts the exported file on the clipboard, ready to paste into a chat or folder.

## Download

Grab the latest zip from **Releases**. After that the app can update itself from **Settings > Updates**. Every version bump in `src-tauri/tauri.conf.json` pushed to `main` publishes a new release automatically (other pushes still leave a test build under **Actions**). Unzip it anywhere and run `dxcap.exe` (keep `ffmpeg.exe` next to it).

## Viewers (image, audio, video) and the text editor

Three small built-in viewers in one window, for the files you just want to look at or listen to. Double-click (or Enter) a library card, drop files on the app, or use Explorer. They run on their own too: `dxcap.exe --view <file>` opens only the viewer, without the editor.

- **Images** (png, jpg, webp, bmp, gif, avif): ← / → through the other images in the folder, scroll wheel zooms toward the cursor, drag pans, Space or double-click toggles fit / 100%, **R** / **L** rotate (view only), Ctrl+C copies the file, **F** shows the image fullscreen with no controls.
- **Audio** (mp3, flac, wav, ogg, opus, m4a, ...): one file plays alone with a visualizer and a waveform you can click to seek. The list button (or dropping a folder or several files) turns it into a playlist: click selects, double-click plays, **Del** or right-click removes entries from the list (never from the disk, and never the playing one). When one entry is left it goes back to single mode.
- **Video**: Space plays and pauses, ← / → jump 5 s (Shift: 1 s), ↑ / ↓ volume, **M** mute, **S** snapshot (full-res PNG, same as the editor), **F** fullscreen. Files the built-in player can't decode (HEVC, some MKV/AVI) offer to open in the editor instead.
- The flat app icon at the right end of the bar opens the file in the editor.
- **Text** (txt, md, log, srt, csv, json, ini, yaml, xml, and similar; up to 2 MB): opens ready to type in. Double-click (or Enter) in the library or "Open with" opens its own window, one per file; the **Edit** button (or **E**) on a library card, or dropping the file on the app, opens it as a tab next to your clips and screenshots instead. It is modelled on Windows Notepad and kept small: find (**Ctrl+F**, Enter / Shift+Enter or F3 for next / previous, match-case toggle), word wrap (**Alt+Z**), line numbers, zoom (**Ctrl+wheel**, **Ctrl+0** resets), **Ctrl+S** saves. Saving keeps the file's own encoding (UTF-8, UTF-16, old ANSI) and line endings. Unsaved edits are kept as a draft when you close the window and come back the next time you open the file ("Restored your unsaved changes", Keep or Discard), so there is never a "Save changes?" prompt. Enter keeps the current indent; Tab / Shift+Tab indent or outdent the selected lines. The window title shows a teal dot while there are unsaved changes.

## Canvas

A free-form board for images, sounds, videos, notes, links and small flowcharts. **+** > **New canvas** (or right-click empty library space) creates a `.dxcanvas` file in the library folder and opens it as a tab; it saves itself as you work. Double-click it in the library for a window of its own (**E** or **Edit** opens the tab). Both can be open at once and stay in step.

- Drop images, audio and videos from Explorer, or paste them: **Ctrl+C** in the library copies everything selected, **Ctrl+V** lays it all out on the canvas. Text and links can be pasted too. YouTube links become players, links to an image show the image, other links become a card. Files are linked by their path (move the file and the canvas can't find it); pasted pictures that aren't a file are stored inside the canvas file.
- Videos play on the canvas. Double-click one (or its fullscreen button) for the fullscreen player; **Esc** goes back to the canvas at the same spot.
- Click the name at the top left (or press **F2**) to rename the file. The screenshot editor's file name at the bottom left works the same way.
- **T** text, **N** text card, **R** / **O** / **D** flowchart shapes, **A** connector. Double-click edits whatever is under the mouse (notes, shapes, arrow labels), double-click on empty space adds text. Text is centered; the toolbar above a selected item sets left or right.
- **P** draws: pick a color and thickness, hold **Shift** for a straight line, **E** switches to the eraser. **V** or **Esc** stops drawing. A finished stroke can be moved, resized and recolored like anything else.
- Drag any edge to resize, the round handle above an image to rotate it. **G** toggles grid snapping (15° steps for rotation), **Ctrl** flips it while dragging. Hold **Shift** for the connector dots.
- **Space** + drag or the middle mouse button pans, **Ctrl+wheel** zooms, **F** fits everything, **Ctrl+Z** / **Ctrl+Y** undo and redo.

### Right-click "Open with dx.cap"

Tick the checkbox on the start screen. It adds entries under your user account (no admin), pointing at wherever the exe is right now: **Open with dx.cap** (the built-in viewer) for images, audio and video, and **Edit with dx.cap** (the editor) for videos, just below it. dx.cap also appears in the **Open with** list and in Windows **Settings > Apps > Default apps**, so you can make it the default app for those file types (text files and canvases appear in the **Open with** list only, not in the right-click menu) (Windows only lets you pick the default yourself, e.g. right-click a file > Open with > Choose another app > dx.cap > Always). If you move the folder, or after updating from an older version, tick it again (untick and tick if it already looks ticked). On Windows 11 the right-click entries are under "Show more options". You can also drag a video onto the exe.

## Develop (Windows)

One-time setup in PowerShell:

```
winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
winget install Rustlang.Rustup
winget install OpenJS.NodeJS.LTS
winget install Git.Git
```

Then (in a new PowerShell window):

```
git clone https://github.com/Dacciox/dx.cap
cd dx.cap
npm install
npm run ffmpeg    # downloads FFmpeg to src-tauri/binaries/
npm run dev       # runs the app; HTML/CSS/JS changes reload instantly
npm run build     # portable exe in src-tauri/target/release/
```

Tests: `cd src-tauri && cargo test` (add `-- --include-ignored` for end-to-end runs with a real `ffmpeg` on PATH).

**Download from a link:** the **+** button (or Ctrl+V with a link copied) fetches a video or its audio with [yt-dlp](https://github.com/yt-dlp/yt-dlp) into your library folder. yt-dlp is downloaded next to the app on first use and kept up to date. Only for content you have the right to save; DRM-protected services are not supported.

Built with [Tauri 2](https://tauri.app) and a plain HTML/JS front end. Fonts: Monda and Azeret Mono (SIL Open Font License, see `src/fonts/`). Bundles a GPL build of [FFmpeg](https://ffmpeg.org) from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds).

## Instant replay (experimental)

A ShadowPlay-style background recorder, at the bottom of the start screen. Turn it on and it keeps the last 30 s to 5 min of your game ready; press the hotkey (default **Alt+F10**) and the buffer is joined into `Replay <game> <date>.mp4` in your clip folder, with no re-encode. The clip then shows up at the top of the library with a REPLAY tag.

- Records only the focused fullscreen or borderless game and that game's audio (Windows 10 2004+ / 11), so Discord and music stay out. Optionally falls back to the whole desktop.
- Video is encoded on your GPU (NVENC, AMF or Quick Sync) when available. Chunks are written to `%TEMP%\cliptrimmer-replay` and deleted as the buffer rolls.
- With replay on, closing the window keeps recording from the tray. The tray menu saves, pauses and quits.
- Limits: exclusive-fullscreen games and games with anti-cheat can block capture (the strip says so; try borderless windowed). Windowed games aren't auto-detected yet.

## Screenshots and region recording

Work whenever the app runs (editor open or in the tray). Keys (and a soft camera sound, on by default) are in **Settings**, next to the instant replay strip.

- **Print Screen**: the monitor the mouse is on, saved at once.
- **Ctrl+Print Screen**: the screen freezes (no dimming); drag a region, or just click a window, and it is saved the moment you let go. Esc or right-click cancels.
- **Shift+Print Screen**: same selection, then it records that area (desktop audio, GPU encoder, 30 fps) into `Captures\Region <date>.mp4`. A dashed red frame with a timer sits just outside the area. Press the key again (or use the tray) to stop.
- Screenshots go to the clipboard and to `Screenshots` in your clip folder, then a toast appears; click it to open the image in the editor. Print Screen is swallowed while the app runs so the Snipping Tool doesn't open as well.
- The library shows them with SHOT / REGION tags and an All / Videos / Shots switch. Double-click a screenshot to open the editor: crop, rectangle, circle, arrow, line, pen, numbered steps and pixelate, four colours, three widths, undo/redo. The two buttons beside the zoom turn the picture 90° (Ctrl+R right, Ctrl+Shift+R left). **Ctrl+scroll** zooms, scroll moves up/down, **Alt+scroll** moves sideways, Ctrl+0 fits. Ctrl+C copies the result, **Save** overwrites a PNG, **Save copy** writes `<name> edited.png`. Crop is the default tool: drag inside the box to move it, drag an edge or corner to resize, drag outside to start a new one.
- Region recording covers one monitor (the one under the area's centre). Exclusive-fullscreen games and protected windows may capture black or fail.
