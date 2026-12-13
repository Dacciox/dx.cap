# Clip Trimmer

A small Windows app for two jobs: **cut a clip** and **shrink it to a target size** (Discord's 10/20/50/500 MB limits, or any custom size).

## Use it

1. Drop a video on the window (or Ctrl+O).
2. Set the start and end: drag the handles, or press **I** / **O** at the playhead.
3. Pick a max size, or **Original** to keep full quality.
4. **Export.** The result is saved next to the source as `name_clip.mp4`.

| Key | Action |
|---|---|
| Space | Play / pause |
| I / O | Set start / end at playhead |
| ← / → | Step one frame (Shift: one second) |
| ↑ / ↓, M | Preview volume, mute |
| Home / End | Jump to start / end of selection |
| Ctrl+Enter | Export |

## What it does under the hood

- **Original / already small enough:** lossless cut (stream copy). Instant, no quality loss, but the start snaps to the nearest keyframe. Tick **Exact cut** to re-encode for a frame-accurate cut.
- **Target size:** two-pass H.264 encode at the bitrate that fits the size, with a ~4% safety margin. When the bitrate is low it lowers resolution (1080p → 720p → 480p → 360p) and caps 60 fps to 30 fps so it still looks clean. If the result overshoots, it re-runs once at a lower bitrate.
- Files the built-in player can't preview (HEVC, some MKV/AVI) get a quick low-res preview copy. Exports always use the original.
- Output is H.264 + AAC MP4, which plays inline on Discord.

## Download

Every push to `main` builds the app in GitHub Actions: open the latest run under **Actions → Build Windows app** and download the `ClipTrimmer-portable-win64` artifact. Unzip it anywhere and run `Clip Trimmer.exe` (keep `ffmpeg.exe` next to it). Pushing a `v*` tag also publishes a release.

### Right-click "Open with Clip Trimmer"

Tick the checkbox on the start screen. It adds the entry for common video types under your user account (no admin), pointing at wherever the exe is right now. If you move the folder, tick it again. On Windows 11 it's under "Show more options". You can also drag a video onto the exe.

## Develop

Needs Node 22+, Rust, and an `ffmpeg` binary placed at `src-tauri/binaries/ffmpeg-<target-triple>[.exe]` (for example `ffmpeg-x86_64-pc-windows-msvc.exe`).

```
npm install
npm run dev       # run with hot reload
npm run build     # release build
cd src-tauri && cargo test                  # unit tests
cd src-tauri && cargo test -- --ignored     # end-to-end with real ffmpeg on PATH
```

Built with [Tauri 2](https://tauri.app) and a plain HTML/JS front end. Bundles a GPL build of [FFmpeg](https://ffmpeg.org) from [BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds).
