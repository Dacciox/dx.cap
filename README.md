# Clip Trimmer

A small Windows app for two jobs: **cut a clip** and **shrink it to a target size** (Discord's 10/20/50/500 MB limits, or any custom size).

## Use it

1. Drop a video on the window (or Ctrl+O), or pick one from the **Clips** panel on the start screen. Choose your clip folder there once, and every video in it and its subfolders shows up with a thumbnail, newest first. Thumbnails are cached in `%TEMP%\cliptrim-thumbs`.
2. Set the start and end: drag the handles, or press **I** / **O** at the playhead. Want several parts joined into one file? Press **A** (or the **+** button) to add another cut at the playhead. Click a cut to edit it, grab the edge of any cut to resize it, and right-click a cut to remove it, keep only it, or reset to the whole clip. Playback skips the gaps.
3. Pick a max size, or **Original** to keep full quality.
4. **Several clips?** Drop more videos, press **+** in the **Clips** list (it opens your clip library), or use Ctrl+O with several files selected. Each clip keeps its own cuts, name, size and options; click one to switch. As soon as the list holds more than one clip the **Export** button becomes **Export all**: the clips export one after another ("2 of 5" in the progress bar) while you keep editing the waiting ones. Right-click a clip to export only that one. Ctrl+B collapses the list to a thumbnail strip.
5. **Export.** The result is saved next to the source as `name_clip.mp4`. Click the name in the status bar (or press **F2**) to choose another one; after the export, **Rename** changes it again. In the clip library, right-click a clip (or hover it and press **F2**) to rename the file.

| Key | Action |
|---|---|
| Space | Play / pause |
| I / O | Set start / end at playhead |
| ← / → | Step one frame (Shift: one second) |
| ↑ / ↓, M | Preview volume, mute |
| S | Snapshot: save the current frame as a full-res PNG from the original |
| A | Add a cut at the playhead |
| Del | Remove the active cut |
| Tab / Shift+Tab | Next / previous cut |
| Ctrl+Z | Undo the last cut change |
| F2 | Rename the export |
| Home / End | Jump to start / end of the active cut |
| Ctrl+Enter | Export (all clips in the list) |
| Ctrl+B | Collapse / expand the clip list |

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

Grab the latest zip from **Releases**. Every version bump in `src-tauri/tauri.conf.json` pushed to `main` publishes a new release automatically (other pushes still leave a test build under **Actions**). Unzip it anywhere and run `Clip Trimmer.exe` (keep `ffmpeg.exe` next to it).

### Right-click "Open with Clip Trimmer"

Tick the checkbox on the start screen. It adds the entry for common video types under your user account (no admin), pointing at wherever the exe is right now. If you move the folder, tick it again. On Windows 11 it's under "Show more options". You can also drag a video onto the exe.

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
git clone https://github.com/Dacciox/clip-trimmer
cd clip-trimmer
npm install
npm run ffmpeg    # downloads FFmpeg to src-tauri/binaries/
npm run dev       # runs the app; HTML/CSS/JS changes reload instantly
npm run build     # portable exe in src-tauri/target/release/
```

Tests: `cd src-tauri && cargo test` (add `-- --include-ignored` for end-to-end runs with a real `ffmpeg` on PATH).

Built with [Tauri 2](https://tauri.app) and a plain HTML/JS front end. Fonts: Monda and Azeret Mono (SIL Open Font License, see `src/fonts/`). Bundles a GPL build of [FFmpeg](https://ffmpeg.org) from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds).

## Instant replay (experimental)

A ShadowPlay-style background recorder, at the bottom of the start screen. Turn it on and it keeps the last 30 s to 5 min of your game ready; press the hotkey (default **Alt+F10**) and the buffer is joined into `Replay <game> <date>.mp4` in your clip folder, with no re-encode. The clip then shows up at the top of the library with a REPLAY tag.

- Records only the focused fullscreen or borderless game and that game's audio (Windows 10 2004+ / 11), so Discord and music stay out. Optionally falls back to the whole desktop.
- Video is encoded on your GPU (NVENC, AMF or Quick Sync) when available. Chunks are written to `%TEMP%\cliptrimmer-replay` and deleted as the buffer rolls.
- With replay on, closing the window keeps recording from the tray. The tray menu saves, pauses and quits.
- Limits: exclusive-fullscreen games and games with anti-cheat can block capture (the strip says so; try borderless windowed). Windowed games aren't auto-detected yet.

## Screenshots

Works whenever the app runs (editor open or in the tray).

- **Print Screen**: the screen freezes and dims; drag a region (handles to resize, arrow keys nudge by 1 px, Shift+arrows resize), then **Enter** saves, **Ctrl+C** only copies, **Esc** cancels. Pressing Print Screen again also cancels.
- **Ctrl+Print Screen**: saves all monitors at once, no overlay.
- Both go to the clipboard and into `Screenshots` inside your clip folder (`Screenshot <date>.png`), then a toast appears; click it to open the image. Tray menu has the same two actions.
- Screenshots show up in the clip library with a SHOT tag and an All / Videos / Shots switch. Double-click opens the image editor: crop, rectangle, circle, arrow, line, pen, numbered steps and pixelate, in four colours and three widths, with undo/redo. Ctrl+C copies the result, **Save** overwrites a PNG (other formats are saved as a new PNG), **Save copy** writes `<name> edited.png`.
- Print Screen is swallowed while the app runs so the Snipping Tool doesn't open as well. Games in exclusive fullscreen and protected windows may capture black.

## Region recording

**Shift+Print Screen** opens the same overlay: drag the area and press **Enter** (or press **R** after Print Screen). Recording starts at once with desktop audio, 30 fps on the GPU encoder, into `Captures\Region <date>.mp4` in your clip folder. A dashed red frame with a timer sits just outside the area (not in the video). Press **Shift+Print Screen** again, or use the tray menu, to stop; a toast opens the clip. It shows in the library with a REGION tag.

- One monitor at a time: the area is limited to the monitor under its centre.
- Games with anti-cheat or exclusive fullscreen may not be capturable.
