//! Everything that talks to FFmpeg: probing, planning an export, and running it.
//! Kept free of Tauri types so it can be unit-tested on its own.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Bytes in one "MB" for target sizes. Decimal MB is slightly smaller than MiB,
/// so it errs on the safe side for upload limits.
const MB: f64 = 1_000_000.0;

pub fn ffmpeg_path() -> PathBuf {
    let exe = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    // Bundled copy sits next to the app executable.
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let p = dir.join(exe);
            if p.exists() {
                return p;
            }
        }
    }
    PathBuf::from(exe) // fall back to PATH (dev)
}

pub(crate) fn command() -> Command {
    let mut c = command_interactive();
    c.arg("-nostdin");
    c
}

/// Like `command()` but FFmpeg reads its stdin, so a caller that pipes it can send "q" to finish a file cleanly.
pub(crate) fn command_interactive() -> Command {
    let mut c = Command::new(ffmpeg_path());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c.arg("-hide_banner");
    c
}

// ---------------------------------------------------------------- probe

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Probe {
    pub path: String,
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub vcodec: String,
    pub has_audio: bool,
    pub acodec: String,
    pub size_bytes: u64,
    /// Names of the audio tracks in file order ("Game", "Desktop", "Mic" in an instant replay,
    /// else "Track N"). Empty when there is no audio.
    #[serde(default)]
    pub audio_tracks: Vec<String>,
}

/// How far the first audio sample is from the first video frame in the file, in seconds
/// (positive = the sound starts later than the picture). Read from the packet timestamps, so
/// it shows whether the file itself is out of sync, independent of any player.
pub fn av_offset(path: &str) -> Option<f64> {
    let out = command()
        .args(["-v", "error", "-t", "4", "-i", path, "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "framecrc", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    parse_av_offset(&String::from_utf8_lossy(&out.stdout))
}

/// Timestamps (seconds) of the video's keyframes. Only keyframes are decoded, so it is quick.
pub fn keyframes(path: &str) -> Vec<f64> {
    let out = command()
        .args(["-v", "info", "-skip_frame", "nokey", "-i", path, "-map", "0:v:0", "-an", "-vf", "showinfo", "-vsync", "0", "-f", "null", "-"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output();
    let Ok(out) = out else { return vec![] };
    parse_keyframes(&String::from_utf8_lossy(&out.stderr))
}

fn parse_keyframes(text: &str) -> Vec<f64> {
    let mut v: Vec<f64> = text
        .lines()
        .filter(|l| l.contains("Parsed_showinfo"))
        .filter_map(|l| {
            let r = l.split("pts_time:").nth(1)?;
            r.split_whitespace().next()?.parse::<f64>().ok()
        })
        .collect();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v.dedup_by(|a, b| (*a - *b).abs() < 1e-4);
    v
}

fn parse_av_offset(text: &str) -> Option<f64> {
    let mut tb: [f64; 2] = [0.0; 2];
    let mut first: [Option<f64>; 2] = [None; 2];
    let (mut aac, mut rate) = (false, 0.0f64);
    for line in text.lines() {
        if let Some(r) = line.strip_prefix("#codec_id 1:") {
            aac = r.trim() == "aac";
        } else if let Some(r) = line.strip_prefix("#sample_rate 1:") {
            rate = r.trim().parse().unwrap_or(0.0);
        } else if let Some(r) = line.strip_prefix("#tb ") {
            let (i, v) = r.split_once(':')?;
            let (n, d) = v.trim().split_once('/')?;
            if let Ok(i) = i.trim().parse::<usize>() {
                if i < 2 {
                    tb[i] = n.trim().parse::<f64>().ok()? / d.trim().parse::<f64>().ok()?;
                }
            }
        } else if !line.starts_with('#') {
            let f: Vec<&str> = line.split(',').map(|x| x.trim()).collect();
            if f.len() < 3 {
                continue;
            }
            let (Ok(i), Ok(pts)) = (f[0].parse::<usize>(), f[2].parse::<f64>()) else { continue };
            if i < 2 && tb[i] > 0.0 {
                let t = pts * tb[i];
                // Video comes out in decode order: the first *shown* frame is the lowest pts.
                first[i] = Some(first[i].map_or(t, |x: f64| if i == 0 { x.min(t) } else { x }));
            }
        }
    }
    let mut off = first[1]? - first[0]?;
    // Every AAC stream starts with 1024 samples of encoder delay, so its first packet sits
    // ~21 ms before the real sound. That isn't a sync error: take it out.
    if aac && rate > 0.0 {
        off += 1024.0 / rate;
    }
    Some(off)
}

pub fn probe(path: &str) -> Result<Probe, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("Can't read file: {e}"))?;
    let out = command()
        .arg("-i")
        .arg(path)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Couldn't start FFmpeg ({}): {e}", ffmpeg_path().display()))?;
    let text = String::from_utf8_lossy(&out.stderr);
    parse_probe(&text, path, meta.len())
}

fn parse_probe(text: &str, path: &str, size_bytes: u64) -> Result<Probe, String> {
    let dur_re = Regex::new(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)").unwrap();
    let res_re = Regex::new(r"[ ,](\d{2,5})x(\d{2,5})[ ,\[]").unwrap();
    let fps_re = Regex::new(r"([\d.]+) fps").unwrap();
    let tbr_re = Regex::new(r"([\d.]+)k? tbr").unwrap();
    let codec_re = Regex::new(r"(?:Video|Audio): ([A-Za-z0-9_]+)").unwrap();

    let duration = dur_re
        .captures(text)
        .map(|c| {
            c[1].parse::<f64>().unwrap() * 3600.0
                + c[2].parse::<f64>().unwrap() * 60.0
                + c[3].parse::<f64>().unwrap()
        })
        .ok_or("This file doesn't look like a video FFmpeg can read.")?;

    let vline = text
        .lines()
        .find(|l| l.contains("Stream #") && l.contains(" Video: ") && !l.contains("attached pic"))
        .ok_or("No video stream found in this file.")?;
    let (mut width, mut height) = res_re
        .captures(vline)
        .map(|c| (c[1].parse().unwrap_or(0), c[2].parse().unwrap_or(0)))
        .unwrap_or((0, 0));
    let fps = fps_re
        .captures(vline)
        .or_else(|| tbr_re.captures(vline))
        .and_then(|c| c[1].parse().ok())
        .unwrap_or(30.0);
    let vcodec = codec_re
        .captures(vline)
        .map(|c| c[1].to_string())
        .unwrap_or_default();

    // Phone videos store rotation as metadata; FFmpeg auto-rotates on encode,
    // so report the dimensions as displayed.
    if Regex::new(r"rotation of -?(90|270)").unwrap().is_match(text) {
        std::mem::swap(&mut width, &mut height);
    }

    let aline = text
        .lines()
        .find(|l| l.contains("Stream #") && l.contains(" Audio: "));
    let acodec = aline
        .and_then(|l| codec_re.captures(l))
        .map(|c| c[1].to_string())
        .unwrap_or_default();

    Ok(Probe {
        path: path.to_string(),
        duration,
        width,
        height,
        fps,
        vcodec,
        has_audio: aline.is_some(),
        acodec,
        size_bytes,
        audio_tracks: audio_track_names(text),
    })
}

/// One name per audio stream. Replays tag their tracks through the stream's handler name.
fn audio_track_names(text: &str) -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    let mut in_audio = false;
    for l in text.lines() {
        if l.contains("Stream #") {
            in_audio = l.contains(" Audio: ");
            if in_audio {
                v.push(format!("Track {}", v.len() + 1));
            }
        } else if in_audio {
            if let Some(h) = l.trim().strip_prefix("handler_name") {
                let h = h.trim_start_matches(|c: char| c == ' ' || c == ':').trim();
                if matches!(h, "Game" | "Desktop" | "Mic") {
                    if let Some(last) = v.last_mut() {
                        *last = h.to_string();
                    }
                }
            }
        }
    }
    v
}

// ---------------------------------------------------------------- plan

#[derive(Debug, Clone, Deserialize)]
pub struct Job {
    /// The parts of the clip to keep, in seconds, joined in this order.
    pub segments: Vec<[f64; 2]>,
    /// Output file name without extension; empty/None = `name_clip`.
    #[serde(default)]
    pub name: Option<String>,
    /// None = keep original quality (no size target).
    pub target_mb: Option<f64>,
    /// Re-encode so the cut is frame-accurate instead of snapping to keyframes.
    pub exact: bool,
    pub mute: bool,
    /// Use the graphics card's H.264 encoder when one is available.
    #[serde(default)]
    pub gpu: bool,
    /// Even out the audio loudness (EBU R128 loudnorm).
    #[serde(default)]
    pub normalize: bool,
    /// Other clips joined after this one, in order (each with its own cuts).
    #[serde(default)]
    pub parts: Vec<Part>,
    /// Audio tracks of this clip to keep (several are mixed together). Empty = the first one.
    #[serde(default)]
    pub tracks: Vec<usize>,
    /// Master gain in dB for the whole export (the volume bar), applied after everything else.
    #[serde(default)]
    pub master_db: f64,
    /// Level of each audio track in dB (indexed by track number, missing = 0), applied before mixing.
    #[serde(default)]
    pub levels: Vec<f64>,
    /// Crop of the picture as [x, y, width, height] in source pixels (None = whole frame).
    #[serde(default)]
    pub crop: Option<[u32; 4]>,
    /// Set by `export` itself: the lossless cut came out bigger than the target, so compress instead.
    #[serde(skip)]
    pub no_copy: bool,
}

/// A clip joined onto the end of the job's own clip.
#[derive(Debug, Clone, Deserialize)]
pub struct Part {
    pub probe: Probe,
    pub segments: Vec<[f64; 2]>,
    /// Its own audio tracks and levels, as in `Job`.
    #[serde(default)]
    pub tracks: Vec<usize>,
    #[serde(default)]
    pub levels: Vec<f64>,
}

/// One piece of the output: a stretch of one source file.
#[derive(Debug, Clone)]
struct Src {
    path: String,
    start: f64,
    end: f64,
    audio: bool,
    /// Audio tracks of this file to keep (never empty).
    tracks: Vec<usize>,
    /// Level in dB of each of `tracks`.
    db: Vec<f64>,
}

/// Single-pass loudness normalisation to -14 LUFS. loudnorm upsamples to
/// 192 kHz internally, so the output rate is set back to 48 kHz.
fn normalize_args() -> Vec<String> {
    vec![s("-af"), s(LOUDNORM), s("-ar"), s("48000")]
}

// ---------------------------------------------------------------- GPU

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Gpu {
    Nvenc,
    Amf,
    Qsv,
}

impl Gpu {
    pub(crate) fn encoder(self) -> &'static str {
        match self {
            Gpu::Nvenc => "h264_nvenc",
            Gpu::Amf => "h264_amf",
            Gpu::Qsv => "h264_qsv",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Gpu::Nvenc => "NVIDIA",
            Gpu::Amf => "AMD",
            Gpu::Qsv => "Intel",
        }
    }
    fn pix_fmt(self) -> &'static str {
        if self == Gpu::Qsv { "nv12" } else { "yuv420p" }
    }
    /// Constant-quality settings for "no size target" re-encodes.
    fn quality_args(self) -> Vec<String> {
        let v: &[&str] = match self {
            Gpu::Nvenc => &["-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0"],
            Gpu::Amf => &["-quality", "quality", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22"],
            Gpu::Qsv => &["-preset", "slower", "-global_quality", "21"],
        };
        v.iter().map(|x| x.to_string()).collect()
    }
    /// Bitrate-targeted settings (single pass; GPU encoders don't do x264-style 2-pass).
    fn bitrate_args(self, kbps: u32) -> Vec<String> {
        let mut v: Vec<String> = match self {
            Gpu::Nvenc => ["-preset", "p5", "-tune", "hq", "-rc", "vbr", "-multipass", "fullres"].map(String::from).to_vec(),
            Gpu::Amf => ["-quality", "quality", "-rc", "vbr_peak"].map(String::from).to_vec(),
            Gpu::Qsv => ["-preset", "slower"].map(String::from).to_vec(),
        };
        v.extend([
            "-b:v".into(), format!("{kbps}k"),
            "-maxrate".into(), format!("{}k", kbps * 3 / 2),
            "-bufsize".into(), format!("{}k", kbps * 2),
        ]);
        v
    }
}

/// First hardware H.264 encoder that actually works on this machine
/// (FFmpeg lists them even without the hardware, so test-encode a few frames).
pub fn detect_gpu() -> Option<Gpu> {
    static CACHE: std::sync::OnceLock<Option<Gpu>> = std::sync::OnceLock::new();
    *CACHE.get_or_init(|| {
        [Gpu::Nvenc, Gpu::Amf, Gpu::Qsv].into_iter().find(|g| {
            command()
                .args(["-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=640x360:d=0.2",
                       "-frames:v", "5", "-pix_fmt", g.pix_fmt(), "-c:v", g.encoder(), "-f", "null", "-"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        })
    })
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Stream copy: instant, lossless, cut snaps to keyframes.
    Copy,
    /// High-quality re-encode, no size target.
    Reencode,
    /// Two-pass encode to hit a file size.
    Target,
}

#[derive(Debug, Clone, Serialize)]
pub struct Plan {
    pub mode: Mode,
    pub duration: f64,
    pub video_kbps: u32,
    pub audio_kbps: u32,
    /// Output width/height after any downscale.
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub fps_capped: bool,
    pub est_mb: Option<f64>,
    /// Size of the selection if cut without re-encoding.
    pub src_est_mb: f64,
    pub summary: String,
    /// File name the export will be saved as (after avoiding existing files).
    pub out_name: String,
    /// The requested name was taken, so `out_name` got a `_2`-style suffix.
    pub out_renamed: bool,
}

fn tracks_in(tracks: &[usize], p: &Probe) -> Vec<usize> {
    let mut v: Vec<usize> = tracks.iter().copied().filter(|t| *t < p.audio_tracks.len().max(1)).collect();
    v.sort_unstable();
    v.dedup();
    if v.is_empty() {
        v.push(0);
    }
    v
}

impl Job {
    pub fn joined(&self) -> bool {
        !self.parts.is_empty()
    }

    /// Every piece of the output in order: this clip's cuts, then each joined clip's.
    fn srcs(&self, p: &Probe) -> Vec<Src> {
        let mut v: Vec<Src> = self
            .cuts(p)
            .into_iter()
            .map(|(a, b)| Src { path: p.path.clone(), start: a, end: b, audio: p.has_audio, tracks: self.tracks_of(p), db: self.db_of(p) })
            .collect();
        for part in &self.parts {
            let tracks = tracks_in(&part.tracks, &part.probe);
            let db: Vec<f64> = tracks.iter().map(|t| clamp_db(part.levels.get(*t).copied().unwrap_or(0.0))).collect();
            for [a, b] in &part.segments {
                let (a, b) = (a.max(0.0), b.min(part.probe.duration));
                if b - a >= 0.05 {
                    v.push(Src { path: part.probe.path.clone(), start: a, end: b, audio: part.probe.has_audio, tracks: tracks.clone(), db: db.clone() });
                }
            }
        }
        v
    }

    /// The chosen audio tracks that exist in the clip, or just the first.
    fn tracks_of(&self, p: &Probe) -> Vec<usize> {
        tracks_in(&self.tracks, p)
    }

    /// Level in dB of each chosen track, in the order of `tracks_of`.
    fn db_of(&self, p: &Probe) -> Vec<f64> {
        self.tracks_of(p).iter().map(|t| clamp_db(self.levels.get(*t).copied().unwrap_or(0.0))).collect()
    }

    /// Filters that run on the final audio: loudness normalisation, then the master gain.
    fn post_a(&self) -> Option<String> {
        let mut v: Vec<String> = Vec::new();
        if self.normalize {
            v.push(LOUDNORM.to_string());
        }
        let g = clamp_db(self.master_db);
        if g.abs() > 0.04 {
            v.push(format!("volume={g:.1}dB"));
            if g > 0.0 {
                v.push("alimiter=limit=0.95".into()); // a boost must not clip
            }
        }
        (!v.is_empty()).then(|| v.join(","))
    }

    /// The crop rectangle (x, y, w, h), kept inside the frame and snapped to even numbers
    /// (the encoder needs them); None when there is no crop or it covers the whole frame.
    pub fn crop_rect(&self, p: &Probe) -> Option<(u32, u32, u32, u32)> {
        let [x, y, w, h] = self.crop?;
        let (x, y) = (x.min(p.width.saturating_sub(2)) & !1, y.min(p.height.saturating_sub(2)) & !1);
        let w = (w.min(p.width - x) & !1).max(2);
        let h = (h.min(p.height - y) & !1).max(2);
        if (x, y, w, h) == (0, 0, p.width & !1, p.height & !1) && p.width % 2 == 0 && p.height % 2 == 0 {
            return None;
        }
        Some((x, y, w, h))
    }

    fn any_audio(&self, p: &Probe) -> bool {
        p.has_audio || self.parts.iter().any(|x| x.probe.has_audio)
    }

    /// Size of all pieces as they are in their sources.
    fn src_bytes(&self, p: &Probe) -> f64 {
        let part = |pr: &Probe, segs: &[[f64; 2]]| -> f64 {
            let d: f64 = segs.iter().map(|[a, b]| (b.min(pr.duration) - a.max(0.0)).max(0.0)).sum();
            pr.size_bytes as f64 * d / pr.duration.max(0.001)
        };
        part(p, &self.segments) + self.parts.iter().map(|x| part(&x.probe, &x.segments)).sum::<f64>()
    }

    /// Segments clamped to the clip, too-short ones dropped.
    pub fn cuts(&self, p: &Probe) -> Vec<(f64, f64)> {
        self.segments
            .iter()
            .map(|[a, b]| (a.max(0.0), b.min(p.duration)))
            .filter(|(a, b)| b - a >= 0.05)
            .collect()
    }
}

pub fn plan(job: &Job, p: &Probe) -> Result<Plan, String> {
    let cropped = job.crop_rect(p);
    // From here on `p` is the picture that gets encoded: the cropped area, when there is a crop.
    let shadow;
    let p = match cropped {
        Some((_, _, w, h)) => {
            shadow = Probe { width: w, height: h, ..p.clone() };
            &shadow
        }
        None => p,
    };
    let srcs = job.srcs(p);
    let dur: f64 = srcs.iter().map(|x| x.end - x.start).sum();
    if dur < 0.1 {
        return Err("The selection is too short.".into());
    }
    let joined = job.joined();
    let multi = srcs.len() > 1;
    let has_audio = job.any_audio(p) && !job.mute;
    let copy_est_mb = job.src_bytes(p) / MB;
    let src_kbps = (job.src_bytes(p) * 8.0 / dur.max(0.001) / 1000.0) as u32;

    let base = Plan {
        mode: Mode::Copy,
        duration: dur,
        video_kbps: 0,
        audio_kbps: 0,
        width: p.width,
        height: p.height,
        fps: p.fps,
        fps_capped: false,
        est_mb: Some(copy_est_mb),
        src_est_mb: copy_est_mb,
        summary: String::new(),
        out_name: String::new(),
        out_renamed: false,
    };
    let input = Path::new(&p.path);
    let named = |pl: Plan| -> Plan {
        let ext = if pl.mode == Mode::Copy { source_ext(input) } else { "mp4".into() };
        let (out, renamed) = output_path(input, &ext, job.name.as_deref());
        Plan {
            out_name: out.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            out_renamed: renamed,
            ..pl
        }
    };

    let target = match job.target_mb {
        None => {
            return Ok(named(if joined {
                Plan {
                    mode: Mode::Reencode,
                    est_mb: None,
                    summary: "Joined clips are re-encoded at high quality into one file.".into(),
                    ..base
                }
            } else if cropped.is_some() {
                Plan {
                    mode: Mode::Reencode,
                    est_mb: None,
                    summary: "Cropping needs a re-encode: the cropped picture is encoded at high quality.".into(),
                    ..base
                }
            } else if job.exact {
                Plan {
                    mode: Mode::Reencode,
                    est_mb: None,
                    summary: "Re-encode at high quality for a frame-accurate cut.".into(),
                    ..base
                }
            } else {
                Plan {
                    summary: if multi {
                        format!(
                            "Lossless cut, no re-encode (~{}). Fast, but each cut starts at the nearest keyframe before it, so joins can repeat a few frames.",
                            fmt_mb(copy_est_mb)
                        )
                    } else {
                        format!(
                            "Lossless cut, no re-encode (~{}). Instant, but the start snaps to the nearest keyframe.",
                            fmt_mb(copy_est_mb)
                        )
                    },
                    ..base
                }
            }))
        }
        Some(t) if t > 0.0 => t,
        _ => return Err("Enter a target size above 0 MB.".into()),
    };

    // Already small enough: no need to touch quality.
    if !job.exact && !joined && cropped.is_none() && !job.no_copy && copy_est_mb <= target * 0.95 {
        return Ok(named(Plan {
            summary: format!(
                "Already fits: lossless cut (~{}), no compression needed.",
                fmt_mb(copy_est_mb)
            ),
            ..base
        }));
    }

    // Leave ~4% for container overhead and encoder overshoot.
    let total_kbps = target * MB * 8.0 * 0.96 / dur / 1000.0;
    let audio_kbps: u32 = if !has_audio {
        0
    } else if total_kbps >= 1500.0 {
        128
    } else if total_kbps >= 500.0 {
        96
    } else {
        64
    };
    let mut video_kbps = (total_kbps - audio_kbps as f64).floor();
    // Never ask for more bitrate than the source had.
    video_kbps = video_kbps.min(src_kbps.max(200) as f64);
    if video_kbps < 100.0 {
        return Err(format!(
            "{:.0} s won't fit in {} with watchable quality. Trim it shorter or pick a bigger size.",
            dur,
            fmt_mb(target)
        ));
    }
    let video_kbps = video_kbps as u32;

    // Pick a resolution the bitrate can carry (caps the short side).
    let short = p.width.min(p.height);
    let cap = match video_kbps {
        0..=399 => 360,
        400..=799 => 480,
        800..=1599 => 720,
        1600..=3499 => 1080,
        _ => u32::MAX,
    };
    let (width, height) = if short > cap && short > 0 {
        let scale = cap as f64 / short as f64;
        (even(p.width as f64 * scale), even(p.height as f64 * scale))
    } else {
        (p.width, p.height)
    };
    let fps_capped = p.fps > 31.0 && video_kbps < 2500;
    let fps = if fps_capped { 30.0 } else { p.fps };

    let mut summary = format!(
        "Compress to ≤ {} at {} kbps",
        fmt_mb(target),
        video_kbps
    );
    if (width, height) != (p.width, p.height) {
        summary += &format!(", downscaled to {}p", width.min(height));
    }
    if fps_capped {
        summary += ", 30 fps";
    }
    summary += ".";

    Ok(named(Plan {
        mode: Mode::Target,
        video_kbps,
        audio_kbps,
        width,
        height,
        fps,
        fps_capped,
        est_mb: Some(target * 0.96),
        summary,
        ..base
    }))
}

fn even(v: f64) -> u32 {
    ((v / 2.0).round() as u32 * 2).max(2)
}

fn fmt_mb(mb: f64) -> String {
    if mb >= 100.0 {
        format!("{:.0} MB", mb)
    } else if mb >= 10.0 {
        format!("{:.1} MB", mb)
    } else {
        format!("{:.2} MB", mb)
    }
}

// ---------------------------------------------------------------- run

/// Shared handle so the UI can cancel whatever FFmpeg process is running.
#[derive(Default, Clone)]
pub struct Runner {
    child: Arc<Mutex<Option<Child>>>,
    cancelled: Arc<AtomicBool>,
    /// Held for a whole export or preview: they share the one child and cancel flag, so they take turns.
    turn: Arc<Mutex<()>>,
}

impl Runner {
    /// Stops the running FFmpeg; true if there was one.
    pub fn cancel(&self) -> bool {
        self.cancelled.store(true, Ordering::SeqCst);
        match self.child.lock().unwrap().as_mut() {
            Some(c) => c.kill().is_ok(),
            None => false,
        }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    /// Run ffmpeg with `args`, reporting progress in 0..1 for a clip of `dur` seconds.
    fn run(&self, args: &[String], dur: f64, on_progress: &mut dyn FnMut(f64)) -> Result<(), String> {
        if self.is_cancelled() {
            return Err("Cancelled".into());
        }
        let mut child = command()
            .args(["-progress", "pipe:1", "-nostats", "-loglevel", "error"])
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Couldn't start FFmpeg: {e}"))?;
        let stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        {
            let mut slot = self.child.lock().unwrap();
            *slot = Some(child);
            // Cancel pressed while FFmpeg was starting: `cancel` found no child to kill yet.
            if self.is_cancelled() {
                if let Some(c) = slot.as_mut() {
                    let _ = c.kill();
                }
            }
        }

        let err_thread = std::thread::spawn(move || {
            let mut s = String::new();
            let _ = stderr.read_to_string(&mut s);
            s
        });

        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(v) = line.strip_prefix("out_time_us=") {
                if let Ok(us) = v.trim().parse::<f64>() {
                    on_progress((us / 1e6 / dur).clamp(0.0, 1.0));
                }
            }
        }

        let status = self
            .child
            .lock()
            .unwrap()
            .take()
            .map(|mut c| c.wait())
            .transpose()
            .map_err(|e| e.to_string())?;
        let err = err_thread.join().unwrap_or_default();
        if self.is_cancelled() {
            return Err("Cancelled".into());
        }
        match status {
            Some(s) if s.success() => Ok(()),
            _ => {
                let tail: Vec<&str> = err.lines().rev().take(6).collect();
                let msg = tail.into_iter().rev().collect::<Vec<_>>().join("\n");
                Err(if msg.is_empty() { "FFmpeg failed.".into() } else { msg })
            }
        }
    }
}

/// Windows-safe file name: drops characters Explorer refuses and trailing dots/spaces.
pub fn clean_name(name: &str) -> String {
    let n: String = name
        .chars()
        .filter(|c| !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') && !c.is_control())
        .collect();
    let n = n.trim().trim_end_matches(['.', ' ']).to_string();
    let reserved = ["CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "LPT1", "LPT2", "LPT3"];
    if reserved.contains(&n.to_uppercase().as_str()) {
        format!("{n}_")
    } else {
        n
    }
}

fn source_ext(input: &Path) -> String {
    input.extension().and_then(|e| e.to_str()).unwrap_or("mp4").to_lowercase()
}

/// `<name>.ext` next to the input (default name `stem_clip`), with `_2`, `_3`…
/// added if that file exists. Also says whether a suffix was needed.
pub fn output_path(input: &Path, ext: &str, name: Option<&str>) -> (PathBuf, bool) {
    let dir = input.parent().unwrap_or(Path::new("."));
    let stem = input.file_stem().and_then(|s| s.to_str()).unwrap_or("clip");
    let base = name.map(clean_name).filter(|n| !n.is_empty()).unwrap_or_else(|| format!("{stem}_clip"));
    let mut n = 1;
    loop {
        let file = if n == 1 { format!("{base}.{ext}") } else { format!("{base}_{n}.{ext}") };
        let p = dir.join(file);
        if !p.exists() {
            return (p, n > 1);
        }
        n += 1;
    }
}

/// Rename `path` to `new_name` (extension kept). Refuses to overwrite.
pub fn rename(path: &str, new_name: &str) -> Result<PathBuf, String> {
    let src = Path::new(path);
    let base = clean_name(new_name);
    if base.is_empty() {
        return Err("Enter a name.".into());
    }
    let file = match src.extension().and_then(|e| e.to_str()) {
        Some(ext) => format!("{base}.{ext}"),
        None => base,
    };
    let dst = src.with_file_name(file);
    if dst == src {
        return Ok(dst);
    }
    // Case-only renames on Windows: the "existing" file is the same one.
    let same_file = dst.to_string_lossy().to_lowercase() == src.to_string_lossy().to_lowercase();
    if dst.exists() && !same_file {
        return Err(format!("{} already exists.", dst.file_name().unwrap().to_string_lossy()));
    }
    std::fs::rename(src, &dst).map_err(|e| format!("Couldn't rename: {e}"))?;
    Ok(dst)
}

fn s(v: impl ToString) -> String {
    v.to_string()
}

/// Progress callback: (stage label, fraction 0..1 of the whole export).
pub type Progress<'a> = &'a mut dyn FnMut(&str, f64);

/// Save the frame at `t` seconds from the original file as a full-resolution PNG
/// next to it (`name_snap_1m02.50s.png`).
pub fn snapshot(path: &str, t: f64) -> Result<PathBuf, String> {
    let input = Path::new(path);
    let dir = input.parent().unwrap_or(Path::new("."));
    let stem = input.file_stem().and_then(|s| s.to_str()).unwrap_or("frame");
    let t = t.max(0.0);
    let stamp = format!("{}m{:05.2}s", (t / 60.0).floor() as u64, t % 60.0);
    let mut out = dir.join(format!("{stem}_snap_{stamp}.png"));
    let mut n = 2;
    while out.exists() {
        out = dir.join(format!("{stem}_snap_{stamp}_{n}.png"));
        n += 1;
    }
    let mut err = String::new();
    // At the very end there is no frame after `t` any more: the last one is a little earlier.
    for back in [0.0, 0.1, 0.5] {
        let r = command()
            .args(["-y", "-v", "error", "-ss", &format!("{:.3}", (t - back).max(0.0)), "-i", path, "-map", "0:v:0", "-frames:v", "1", "-update", "1"])
            .arg(&out)
            .stdout(std::process::Stdio::null())
            .output()
            .map_err(|e| format!("Could not run FFmpeg: {e}"))?;
        if std::fs::metadata(&out).map(|m| m.len() > 0).unwrap_or(false) {
            return Ok(out);
        }
        let _ = std::fs::remove_file(&out);
        err = String::from_utf8_lossy(&r.stderr).into_owned();
    }
    Err(err.lines().last().unwrap_or("No frame at this position").to_string())
}

/// H.264 in yuv420p needs even dimensions; an odd one loses its last pixel row or column.
const CROP_EVEN: &str = "crop=trunc(iw/2)*2:trunc(ih/2)*2";
fn is_odd(p: &Probe) -> bool {
    p.width % 2 == 1 || p.height % 2 == 1
}

const LOUDNORM: &str = "loudnorm=I=-14:TP=-1.5:LRA=11";

/// Input options and stream mapping for the selected cuts.
/// One cut: a plain seek, so `-vf`/`-af` can be added later (`filtered` = false).
/// Several cuts: one seeked input per cut, joined with the concat filter so the
/// joins are frame-accurate; `post_v`/`post_a` run on the joined result.
fn source_args(srcs: &[Src], dims: Option<(u32, u32, f64)>, audio: bool, post_v: &[String], post_a: Option<&str>) -> (Vec<String>, bool) {
    let mut a = vec![s("-y")];
    if let ([x], None) = (srcs, dims) {
        a.extend([s("-ss"), format!("{:.3}", x.start), s("-i"), x.path.clone(), s("-t"), format!("{:.3}", x.end - x.start)]);
        if audio && (needs_mix(&x.tracks, &x.db) || post_a.is_some()) {
            // Several tracks mixed into one: needs a filter graph (video joins it only when it has filters).
            let (mix, label) = pick_audio(0, &x.tracks, &x.db);
            let mut graph = format!("{mix}{label}{}[a]", post_a.unwrap_or("anull"));
            if post_v.is_empty() {
                a.extend([s("-map"), s("0:v:0")]);
                a.extend([s("-filter_complex"), graph, s("-map"), s("[a]")]);
            } else {
                graph += &format!(";[0:v:0]{}[v]", post_v.join(","));
                a.extend([s("-filter_complex"), graph, s("-map"), s("[v]"), s("-map"), s("[a]")]);
            }
            return (a, true);
        }
        a.extend([s("-map"), s("0:v:0")]);
        if audio {
            a.extend([s("-map"), format!("0:a:{}?", x.tracks[0])]);
        }
        return (a, false);
    }
    let mut graph = String::new();
    let mut joined = String::new();
    for (i, x) in srcs.iter().enumerate() {
        let d = x.end - x.start;
        a.extend([s("-ss"), format!("{:.3}", x.start), s("-t"), format!("{d:.3}"), s("-i"), x.path.clone()]);
        // Joined clips differ in size and frame rate: bring each to the first clip's.
        let norm = match dims {
            Some((w, h, f)) => format!(",scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={f:.3}"),
            None => String::new(),
        };
        graph += &format!("[{i}:v:0]setpts=PTS-STARTPTS{norm}[v{i}];");
        joined += &format!("[v{i}]");
        if audio {
            let (mix, label) = pick_audio(i, &x.tracks, &x.db);
            if dims.is_none() {
                graph += &format!("{mix}{label}asetpts=PTS-STARTPTS[a{i}];");
            } else if x.audio {
                graph += &format!("{mix}{label}aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a{i}];");
            } else {
                // a clip without sound gets silence, so the join keeps its length
                graph += &format!("anullsrc=r=48000:cl=stereo,atrim=duration={d:.3},asetpts=PTS-STARTPTS[a{i}];");
            }
            joined += &format!("[a{i}]");
        }
    }
    let n = srcs.len();
    if audio {
        graph += &format!("{joined}concat=n={n}:v=1:a=1[vj][aj];");
    } else {
        graph += &format!("{joined}concat=n={n}:v=1:a=0[vj];");
    }
    let pv = if post_v.is_empty() { s("null") } else { post_v.join(",") };
    graph += &format!("[vj]{pv}[v]");
    if audio {
        graph += &format!(";[aj]{}[a]", post_a.unwrap_or("anull"));
    }
    a.extend([s("-filter_complex"), graph, s("-map"), s("[v]")]);
    if audio {
        a.extend([s("-map"), s("[a]")]);
    }
    (a, true)
}

fn clamp_db(v: f64) -> f64 {
    if v.is_finite() { (v * 10.0).round() / 10.0 } else { 0.0 }.clamp(-60.0, 12.0)
}

/// True when the chosen tracks need a filter graph: several to mix, or a level change.
fn needs_mix(tracks: &[usize], db: &[f64]) -> bool {
    tracks.len() > 1 || db.iter().any(|d| d.abs() > 0.04)
}

/// Graph part that picks the audio of input `i`: one track, or several mixed together (the
/// limiter keeps the sum from clipping when game and desktop sound overlap).
/// Returns (graph text ending in `;` or empty, the label to read the audio from).
fn pick_audio(i: usize, tracks: &[usize], db: &[f64]) -> (String, String) {
    let level = |k: usize| db.get(k).copied().unwrap_or(0.0);
    if tracks.is_empty() {
        return (String::new(), format!("[{i}:a:0]"));
    }
    if tracks.len() == 1 && level(0).abs() <= 0.04 {
        return (String::new(), format!("[{i}:a:{}]", tracks[0]));
    }
    let mut g = String::new();
    let mut ins = String::new();
    for (k, t) in tracks.iter().enumerate() {
        if level(k).abs() > 0.04 {
            g += &format!("[{i}:a:{t}]volume={:.1}dB[l{i}_{k}];", level(k));
            ins += &format!("[l{i}_{k}]");
        } else {
            ins += &format!("[{i}:a:{t}]");
        }
    }
    if tracks.len() == 1 {
        // one track with a level change: the filtered stream itself
        return (g, format!("[l{i}_0]"));
    }
    (format!("{g}{ins}amix=inputs={}:normalize=0:duration=longest,alimiter=limit=0.95[m{i}];", tracks.len()), format!("[m{i}]"))
}

/// Audio encoder options after `source_args`.
fn audio_args(codec: &str, kbps: u32, normalize: bool, filtered: bool) -> Vec<String> {
    let mut v = vec![s("-c:a"), s(codec), s("-b:a"), format!("{kbps}k")];
    if normalize {
        if filtered {
            v.extend([s("-ar"), s("48000")]); // loudnorm already in the filter graph
        } else {
            v.extend(normalize_args());
        }
    }
    v
}

/// Lossless export of several cuts: copy each one out, then join them without
/// re-encoding (concat demuxer). Each cut starts on the keyframe before it.
fn export_copy_multi(runner: &Runner, job: &Job, p: &Probe, cuts: &[(f64, f64)], out: &Path, ext: &str, progress: Progress) -> Result<(), String> {
    let tmp = std::env::temp_dir().join(format!("cliptrim-cuts-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    let audio = p.has_audio && !job.mute;
    let tracks = job.tracks_of(p);
    let db = job.db_of(p);
    let mixed = needs_mix(&tracks, &db);
    let total: f64 = cuts.iter().map(|(a, b)| b - a).sum::<f64>().max(0.001);
    let n = cuts.len();
    let result = (|| {
        let mut list = String::new();
        let mut done = 0.0;
        for (i, (start, end)) in cuts.iter().enumerate() {
            let part = tmp.join(format!("part{i}.mkv"));
            let d = end - start;
            let mut a = vec![s("-y"), s("-ss"), format!("{start:.3}"), s("-i"), p.path.clone(), s("-t"), format!("{d:.3}"), s("-map"), s("0:v:0")];
            if audio {
                // each cut keeps just the chosen tracks, so the join below sees them as 0, 1, ...
                for t in &tracks {
                    a.extend([s("-map"), format!("0:a:{t}?")]);
                }
            }
            a.extend([s("-c"), s("copy"), s("-avoid_negative_ts"), s("make_zero"), part.to_string_lossy().into()]);
            let label = format!("Cutting {} of {n}", i + 1);
            runner.run(&a, d, &mut |f| progress(&label, (done + f * d) / total * 0.85))?;
            done += d;
            let path = part.to_string_lossy().replace('\\', "/").replace('\'', r"'\''");
            list += &format!("file '{path}'\n");
        }
        let list_path = tmp.join("list.txt");
        std::fs::write(&list_path, list).map_err(|e| e.to_string())?;
        let mut a = vec![s("-y"), s("-f"), s("concat"), s("-safe"), s("0"), s("-i"), list_path.to_string_lossy().into(), s("-map"), s("0:v:0")];
        let post_all = job.post_a();
        if audio && (mixed || post_all.is_some()) {
            let own: Vec<usize> = (0..tracks.len()).collect();
            let (mix, label) = pick_audio(0, &own, &db);
            let post = post_all.clone().unwrap_or_else(|| "anull".into());
            a.extend([s("-filter_complex"), format!("{mix}{label}{post}[a]"), s("-map"), s("[a]"), s("-c:v"), s("copy"), s("-c:a"), s(if ext == "webm" { "libopus" } else { "aac" }), s("-b:a"), s("192k")]);
            if job.normalize {
                a.extend([s("-ar"), s("48000")]);
            }
        } else if audio {
            a.extend([s("-map"), s("0:a:0?")]);
            if job.normalize {
                a.extend([s("-c:v"), s("copy")]);
                a.extend(audio_args(if ext == "webm" { "libopus" } else { "aac" }, 192, true, false));
            } else {
                a.extend([s("-c"), s("copy")]);
            }
        } else {
            a.extend([s("-c"), s("copy"), s("-an")]);
        }
        if ext == "mp4" || ext == "mov" {
            a.extend([s("-movflags"), s("+faststart")]);
        }
        a.push(out.to_string_lossy().into());
        runner.run(&a, total, &mut |f| progress(&format!("Joining {n} cuts"), 0.85 + f * 0.15))
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    if result.is_err() {
        let _ = std::fs::remove_file(out);
    }
    result
}

pub fn export(runner: &Runner, job: &Job, p: &Probe, progress: Progress) -> Result<PathBuf, String> {
    let _turn = runner.turn.lock().unwrap_or_else(|e| e.into_inner());
    runner.cancelled.store(false, Ordering::SeqCst);
    let copy_planned = plan(job, p).map(|pl| pl.mode == Mode::Copy).unwrap_or(false);
    let out = export_inner(runner, job, p, progress)?;
    // "Already fits" is judged from the average bitrate, but a lossless cut starts on the keyframe before the
    // chosen start (and bitrate varies), so the file can come out over the limit. Compress it then.
    if let Some(t) = job.target_mb.filter(|t| *t > 0.0 && copy_planned && !job.no_copy) {
        let size = std::fs::metadata(&out).map(|m| m.len() as f64).unwrap_or(0.0);
        if size > t * MB {
            let mut j = job.clone();
            j.no_copy = true;
            if plan(&j, p).is_ok() {
                let _ = std::fs::remove_file(&out);
                return export_inner(runner, &j, p, progress);
            }
        }
    }
    Ok(out)
}

fn export_inner(runner: &Runner, job: &Job, p: &Probe, progress: Progress) -> Result<PathBuf, String> {
    let pl = plan(job, p)?;
    let crop = job.crop_rect(p);
    let crop_vf = crop.map(|(x, y, w, h)| format!("crop={w}:{h}:{x}:{y}"));
    let (eff_w, eff_h) = crop.map(|(_, _, w, h)| (w, h)).unwrap_or((p.width, p.height));
    let cuts = job.cuts(p);
    let srcs = job.srcs(p);
    let dims = job.joined().then_some((p.width, p.height, p.fps));
    let multi = srcs.len() > 1;
    let gpu = if job.gpu { detect_gpu() } else { None };
    let input = Path::new(&p.path);
    let dur = pl.duration;
    let audio = job.any_audio(p) && !job.mute;
    let name = job.name.as_deref();
    let cuts_note = if multi { format!(" {} cuts", srcs.len()) } else { String::new() };

    match pl.mode {
        Mode::Copy => {
            // Keep the original container so any codec combo stays valid.
            let ext = source_ext(input);
            let (out, _) = output_path(input, &ext, name);
            if multi {
                export_copy_multi(runner, job, p, &cuts, &out, &ext, progress)?;
                return Ok(out);
            }
            let post = job.post_a();
            let (mut a, filtered) = source_args(&srcs, dims, audio, &[], post.as_deref());
            if !audio {
                a.extend([s("-c"), s("copy"), s("-an")]);
            } else if job.normalize || filtered || post.is_some() {
                // Video stays a lossless copy; only the audio is re-encoded (also when tracks are mixed).
                a.extend([s("-c:v"), s("copy")]);
                a.extend(audio_args(if ext == "webm" { "libopus" } else { "aac" }, 192, job.normalize, filtered));
            } else {
                a.extend([s("-c"), s("copy")]);
            }
            a.extend([s("-avoid_negative_ts"), s("make_zero")]);
            if ext == "mp4" || ext == "mov" {
                a.extend([s("-movflags"), s("+faststart")]);
            }
            a.push(out.to_string_lossy().into());
            let r = runner.run(&a, dur, &mut |f| progress("Cutting", f));
            if r.is_err() {
                let _ = std::fs::remove_file(&out); // don't leave a half-written clip behind
            }
            r.map(|_| out)
        }
        Mode::Reencode => {
            let (out, _) = output_path(input, "mp4", name);
            let post = job.post_a();
            let vf = match &crop_vf {
                Some(c) => vec![c.clone()],
                None if is_odd(p) => vec![s(CROP_EVEN)],
                None => vec![],
            };
            let (mut a, filtered) = source_args(&srcs, dims, audio, &vf, post.as_deref());
            if !filtered && !vf.is_empty() {
                a.extend([s("-vf"), vf.join(",")]);
            }
            match gpu {
                Some(g) => {
                    a.extend([s("-c:v"), s(g.encoder()), s("-pix_fmt"), s(g.pix_fmt())]);
                    a.extend(g.quality_args());
                }
                None => a.extend([s("-c:v"), s("libx264"), s("-preset"), s("medium"), s("-crf"), s("18"), s("-pix_fmt"), s("yuv420p")]),
            }
            if audio {
                a.extend(audio_args("aac", 192, job.normalize, filtered));
            } else {
                a.push(s("-an"));
            }
            a.extend([s("-movflags"), s("+faststart"), out.to_string_lossy().into()]);
            let label = format!("Encoding{cuts_note}{}", if gpu.is_some() { " · GPU" } else { "" });
            let r = runner.run(&a, dur, &mut |f| progress(&label, f));
            if r.is_err() {
                let _ = std::fs::remove_file(&out);
            }
            r.map(|_| out)
        }
        Mode::Target => {
            let (out, _) = output_path(input, "mp4", name);
            let target_bytes = job.target_mb.unwrap_or(0.0) * MB;
            let passlog = std::env::temp_dir().join(format!("cliptrim-{}", std::process::id()));
            let passlog_s: String = passlog.to_string_lossy().into();

            let mut vf = vec![];
            if let Some(c) = &crop_vf {
                vf.push(c.clone());
            }
            if (pl.width, pl.height) != (eff_w, eff_h) {
                vf.push(format!("scale={}:{}:flags=lanczos", pl.width, pl.height));
            } else if crop.is_none() && is_odd(p) {
                vf.push(s(CROP_EVEN));
            }
            if pl.fps_capped {
                vf.push(s("fps=30"));
            }
            let with_audio = pl.audio_kbps > 0;
            let (src1, filtered1) = source_args(&srcs, dims, false, &vf, None);
            let post = job.post_a();
            let (src2, filtered) = source_args(&srcs, dims, with_audio, &vf, post.as_deref());
            let video_args = |kbps: u32, pass: u8, filtered: bool| {
                let mut v = match gpu {
                    Some(g) => {
                        let mut v = vec![s("-c:v"), s(g.encoder()), s("-pix_fmt"), s(g.pix_fmt())];
                        v.extend(g.bitrate_args(kbps));
                        v
                    }
                    None => vec![
                        s("-c:v"), s("libx264"), s("-preset"), s("medium"),
                        s("-b:v"), format!("{kbps}k"),
                        s("-pix_fmt"), s("yuv420p"),
                        // Stream-scoped (:v) so the audio encoder doesn't also look for a pass log,
                        // which newer FFmpeg builds do with a bare -pass.
                        s("-pass:v"), pass.to_string(), s("-passlogfile:v"), passlog_s.clone(),
                    ],
                };
                if !filtered && !vf.is_empty() {
                    v.extend([s("-vf"), vf.join(",")]);
                }
                v
            };

            // Pass 1: analysis only (CPU / x264). GPU encodes are a single pass.
            let (p2_start, p2_span) = if gpu.is_some() { (0.0, 1.0) } else { (0.4, 0.6) };
            let result = (|| {
                if gpu.is_none() {
                    let mut a1 = src1.clone();
                    a1.extend(video_args(pl.video_kbps, 1, filtered1));
                    a1.extend([s("-an"), s("-f"), s("null"), s("-")]);
                    let label = format!("Analyzing{cuts_note} · pass 1 of 2");
                    runner.run(&a1, dur, &mut |f| progress(&label, f * 0.4))?;
                }

                // Pass 2, retrying once with a lower bitrate if it overshot.
                let mut kbps = pl.video_kbps;
                for attempt in 0..3 {
                    let mut a2 = src2.clone();
                    a2.extend(video_args(kbps, 2, filtered));
                    if with_audio {
                        a2.extend(audio_args("aac", pl.audio_kbps, job.normalize, filtered));
                    } else {
                        a2.push(s("-an"));
                    }
                    a2.extend([s("-movflags"), s("+faststart"), out.to_string_lossy().into()]);
                    let label = match (attempt, gpu.is_some()) {
                        (0, false) => format!("Encoding{cuts_note} · pass 2 of 2"),
                        (0, true) => format!("Encoding{cuts_note} · GPU"),
                        _ => s("Re-encoding a bit smaller"),
                    };
                    runner.run(&a2, dur, &mut |f| progress(&label, p2_start + f * p2_span))?;

                    let size = std::fs::metadata(&out).map(|m| m.len() as f64).unwrap_or(0.0);
                    if size <= target_bytes || attempt == 2 {
                        return Ok(());
                    }
                    let audio_bytes = pl.audio_kbps as f64 * 1000.0 / 8.0 * dur;
                    let ratio = (target_bytes * 0.97 - audio_bytes) / (size - audio_bytes).max(1.0);
                    kbps = ((kbps as f64) * ratio.clamp(0.5, 0.97)) as u32;
                }
                Ok(())
            })();

            if let (Some(dir), Some(prefix)) = (passlog.parent(), passlog.file_name().and_then(|n| n.to_str())) {
                if let Ok(entries) = std::fs::read_dir(dir) {
                    for e in entries.flatten() {
                        if e.file_name().to_str().is_some_and(|n| n.starts_with(&format!("{prefix}-"))) {
                            let _ = std::fs::remove_file(e.path());
                        }
                    }
                }
            }
            if result.is_err() {
                let _ = std::fs::remove_file(&out);
            }
            result.map(|_| out)
        }
    }
}

/// Integrated loudness (LUFS) of the selected cuts joined together, so the
/// preview can play at roughly the level "Normalize audio" will produce.
pub fn measure_loudness(path: &str, segments: &[[f64; 2]], tracks: &[usize], levels: &[f64]) -> Result<f64, String> {
    let mut a = vec![s("-hide_banner"), s("-nostats")];
    let mut graph = String::new();
    let cuts: Vec<_> = segments.iter().filter(|[x, y]| y - x >= 0.05).collect();
    if cuts.is_empty() {
        return Err("Nothing selected".into());
    }
    for (i, [start, end]) in cuts.iter().enumerate() {
        a.extend([s("-ss"), format!("{start:.3}"), s("-t"), format!("{:.3}", end - start), s("-i"), s(path)]);
        let db: Vec<f64> = tracks.iter().map(|t| clamp_db(levels.get(*t).copied().unwrap_or(0.0))).collect();
        let (mix, label) = pick_audio(i, if tracks.is_empty() { &[0] } else { tracks }, &db);
        graph += &format!("{mix}{label}");
    }
    graph += &format!("concat=n={}:v=0:a=1,ebur128=framelog=quiet[out]", cuts.len());
    a.extend([s("-filter_complex"), graph, s("-map"), s("[out]"), s("-f"), s("null"), s("-")]);
    let out = command().args(&a).stdout(Stdio::null()).output().map_err(|e| format!("Could not run FFmpeg: {e}"))?;
    let err = String::from_utf8_lossy(&out.stderr);
    let re = Regex::new(r"I:\s+(-?[\d.]+|-inf) LUFS").unwrap();
    let v = re
        .captures_iter(&err)
        .last()
        .map(|c| c[1].parse::<f64>().unwrap_or(-70.0))
        .ok_or_else(|| err.lines().last().unwrap_or("No audio").to_string())?;
    Ok(v)
}

/// Peak level in dB of the chosen audio tracks (mixed, with their levels) every 50 ms, for the volume bar's meter.
pub fn audio_envelope(path: &str, tracks: &[usize], levels: &[f64]) -> Result<Vec<f32>, String> {
    let tracks: Vec<usize> = if tracks.is_empty() { vec![0] } else { tracks.to_vec() };
    let db: Vec<f64> = tracks.iter().map(|t| clamp_db(levels.get(*t).copied().unwrap_or(0.0))).collect();
    let (mix, label) = pick_audio(0, &tracks, &db);
    let graph = format!("{mix}{label}aresample=48000,aformat=channel_layouts=mono,asetnsamples=n=2400:p=0,astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-[o]");
    let out = command()
        .args(["-v", "error", "-nostats", "-i", path, "-vn", "-filter_complex", &graph, "-map", "[o]", "-f", "null", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Could not run FFmpeg: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let v: Vec<f32> = text
        .lines()
        .filter_map(|l| l.split("Peak_level=").nth(1))
        .map(|x| x.trim().parse::<f32>().unwrap_or(-60.0).max(-60.0))
        .collect();
    if v.is_empty() {
        return Err(String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or("No audio").to_string());
    }
    Ok(v)
}

/// Make a copy the built-in player can play. Exports always use the original.
/// `remux`: copy the video stream into a fresh MP4 (seconds, full quality); fixes
/// files whose container the player chokes on. Otherwise re-encode to H.264,
/// on the GPU when available.
pub fn make_preview(runner: &Runner, p: &Probe, remux: bool, tracks: &[usize], levels: &[f64], progress: Progress) -> Result<PathBuf, String> {
    let _turn = runner.turn.lock().unwrap_or_else(|e| e.into_inner());
    runner.cancelled.store(false, Ordering::SeqCst);
    let kind = if remux { "remux" } else { "h264" };
    let mut tracks: Vec<usize> = tracks.iter().copied().filter(|t| *t < p.audio_tracks.len().max(1)).collect();
    tracks.sort_unstable();
    tracks.dedup();
    if tracks.is_empty() {
        tracks.push(0);
    }
    let db: Vec<f64> = tracks.iter().map(|t| clamp_db(levels.get(*t).copied().unwrap_or(0.0))).collect();
    let out = std::env::temp_dir().join(format!(
        "cliptrim-preview-{:x}-{kind}.mp4",
        hash(&format!("{}{}{tracks:?}{db:?}", p.path, p.size_bytes))
    ));
    if out.exists() {
        return Ok(out);
    }
    let tmp = out.with_extension("part.mp4");
    let mixed = needs_mix(&tracks, &db);
    let mut a = vec![s("-y"), s("-i"), p.path.clone(), s("-map"), s("0:v:0")];
    if mixed {
        let (mix, label) = pick_audio(0, &tracks, &db);
        a.extend([s("-filter_complex"), format!("{mix}{label}anull[a]"), s("-map"), s("[a]")]);
    } else {
        a.extend([s("-map"), format!("0:a:{}?", tracks[0])]);
    }
    if remux {
        a.extend([s("-c:v"), s("copy")]);
    } else {
        match detect_gpu() {
            Some(g) => {
                a.extend([s("-vf"), s("scale=-2:'trunc(min(1080,ih)/2)*2'"), s("-c:v"), s(g.encoder()), s("-pix_fmt"), s(g.pix_fmt())]);
                a.extend(g.quality_args());
            }
            None => a.extend([
                s("-vf"), s("scale=-2:'trunc(min(720,ih)/2)*2'"),
                s("-c:v"), s("libx264"), s("-preset"), s("veryfast"), s("-crf"), s("22"), s("-pix_fmt"), s("yuv420p"),
            ]),
        }
        a.extend([s("-g"), s("30")]);
    }
    if p.acodec == "aac" && !mixed {
        a.extend([s("-c:a"), s("copy")]);
    } else {
        a.extend([s("-c:a"), s("aac"), s("-b:a"), s("160k")]);
    }
    a.extend([s("-movflags"), s("+faststart"), tmp.to_string_lossy().into()]);
    let label = if remux { "Preparing preview" } else { "Converting preview" };
    let r = runner.run(&a, p.duration, &mut |f| progress(label, f));
    if let Err(e) = r {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, &out).map_err(|e| e.to_string())?;
    Ok(out)
}

pub(crate) fn hash(v: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    v.hash(&mut h);
    h.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn av_offset_from_framecrc() {
        let t = "#format: frame checksums\n#tb 0: 1/90000\n#media_type 0: video\n#tb 1: 1/48000\n#media_type 1: audio\n0, 8100, 9000, 1500, 10, 0x1\n0, 9600, 12000, 1500, 10, 0x1\n1, 7200, 7200, 1024, 10, 0x1\n";
        // video shows at 0.1 s, audio at 0.15 s
        assert!((parse_av_offset(t).unwrap() - 0.05).abs() < 1e-9);
        // an AAC track's first packet is 1024 samples ahead of the sound, which is not an offset
        let a = t.replace("#media_type 1: audio", "#media_type 1: audio\n#codec_id 1: aac\n#sample_rate 1: 48000");
        assert!((parse_av_offset(&a).unwrap() - (0.05 + 1024.0 / 48000.0)).abs() < 1e-9);
    }

    fn probe_fixture(w: u32, h: u32, fps: f64, dur: f64, size_mb: f64) -> Probe {
        Probe {
            path: "x.mp4".into(),
            duration: dur,
            width: w,
            height: h,
            fps,
            vcodec: "h264".into(),
            has_audio: true,
            acodec: "aac".into(),
            size_bytes: (size_mb * MB) as u64,
            audio_tracks: vec!["Game".into(), "Desktop".into(), "Mic".into()],
        }
    }

    fn job(start: f64, end: f64, target: Option<f64>) -> Job {
        cuts(&[(start, end)], target)
    }

    fn cuts(c: &[(f64, f64)], target: Option<f64>) -> Job {
        Job {
            segments: c.iter().map(|&(a, b)| [a, b]).collect(),
            name: None,
            target_mb: target,
            exact: false,
            mute: false,
            gpu: false,
            normalize: false,
            parts: vec![],
            tracks: vec![],
            levels: vec![],
            master_db: 0.0,
            crop: None,
            no_copy: false,
        }
    }

    #[test]
    fn crop_forces_reencode_and_plans_on_the_cropped_size() {
        let p = probe_fixture(1920, 1080, 60.0, 120.0, 600.0);
        let mut j = cuts(&[(0.0, 20.0)], None);
        j.crop = Some([501, 0, 1081, 1080]); // odd numbers snap to even
        assert_eq!(j.crop_rect(&p), Some((500, 0, 1080, 1080)));
        let pl = plan(&j, &p).unwrap();
        assert_eq!(pl.mode, Mode::Reencode);
        assert_eq!((pl.width, pl.height), (1080, 1080));
        j.crop = Some([0, 0, 1920, 1080]); // the whole frame is no crop
        assert_eq!(j.crop_rect(&p), None);
        assert_eq!(plan(&j, &p).unwrap().mode, Mode::Copy);
        let mut small = cuts(&[(0.0, 20.0)], Some(500.0));
        small.crop = Some([0, 0, 960, 540]);
        assert_ne!(plan(&small, &p).unwrap().mode, Mode::Copy); // fits, but still has to be cropped
    }

    #[test]
    fn multi_cut_plan_uses_total_length() {
        let p = probe_fixture(1920, 1080, 60.0, 120.0, 600.0);
        let pl = plan(&cuts(&[(0.0, 20.0), (50.0, 60.0), (100.0, 130.0)], Some(10.0)), &p).unwrap();
        // 20 + 10 + 20 (clamped to the 120 s clip) = 50 s
        assert!((pl.duration - 50.0).abs() < 1e-9, "{}", pl.duration);
        assert!((pl.src_est_mb - 250.0).abs() < 1e-6);
    }

    #[test]
    fn joined_clips_plan_and_graph() {
        let p = probe_fixture(1920, 1080, 60.0, 100.0, 500.0);
        let mut other = probe_fixture(1280, 720, 30.0, 40.0, 80.0);
        other.path = "other.mp4".into();
        other.has_audio = false;
        let mut j = job(10.0, 30.0, None);
        j.parts = vec![Part { probe: other, segments: vec![[0.0, 10.0]], tracks: vec![], levels: vec![] }];
        let pl = plan(&j, &p).unwrap();
        assert_eq!(pl.mode, Mode::Reencode);
        assert!((pl.duration - 30.0).abs() < 1e-6);
        let srcs = j.srcs(&p);
        let (a, filtered) = source_args(&srcs, Some((1920, 1080, 60.0)), true, &[], None);
        let g = a.join(" ");
        assert!(filtered);
        assert!(g.contains("concat=n=2:v=1:a=1") && g.contains("anullsrc") && g.contains("pad=1920:1080"));
        let t = plan(&{ let mut k = j.clone(); k.target_mb = Some(5.0); k }, &p).unwrap();
        assert_eq!(t.mode, Mode::Target);
    }

    #[test]
    fn audio_tracks_are_named_and_mixed() {
        let t = "  Stream #0:0[0x1](und): Video: h264, 1920x1080\n    Metadata:\n      handler_name    : VideoHandler\n  Stream #0:1[0x2](und): Audio: aac (LC)\n    Metadata:\n      handler_name    : Game\n  Stream #0:2[0x3](und): Audio: aac (LC)\n    Metadata:\n      handler_name    : SoundHandler\n";
        assert_eq!(audio_track_names(t), vec!["Game".to_string(), "Track 2".to_string()]);
        let p = probe_fixture(1920, 1080, 60.0, 100.0, 500.0);
        let mut j = job(0.0, 10.0, None);
        j.tracks = vec![2, 0, 7];
        assert_eq!(j.tracks_of(&p), vec![0, 2]);
        let (a, filtered) = source_args(&j.srcs(&p), None, true, &[], Some(LOUDNORM));
        let g = a.join(" ");
        assert!(filtered && g.contains("[0:a:0][0:a:2]amix=inputs=2:normalize=0") && g.contains("loudnorm") && g.contains("-map [a]"), "{g}");
        j.levels = vec![0.0, -6.0, 3.0];
        let (a, _) = source_args(&j.srcs(&p), None, true, &[], None);
        let g = a.join(" ");
        assert!(g.contains("[0:a:2]volume=3.0dB[l0_1]") && g.contains("[0:a:0][l0_1]amix"), "{g}");
        j.levels.clear();
        j.tracks = vec![1];
        let (a, filtered) = source_args(&j.srcs(&p), None, true, &[], None);
        assert!(!filtered && a.join(" ").contains("-map 0:a:1?"));
    }

    #[test]
    fn parses_keyframe_times() {
        let t = "[Parsed_showinfo_0 @ 0x1] n:   0 pts:      0 pts_time:0       pos: 48 fmt:yuv420p\n[Parsed_showinfo_0 @ 0x1] n:   1 pts:  90000 pts_time:1.5     pos: 99 fmt:yuv420p\nother pts_time:9";
        assert_eq!(parse_keyframes(t), vec![0.0, 1.5]);
    }

    #[test]
    fn names_are_cleaned() {
        assert_eq!(clean_name(" my: clip?. "), "my clip");
        assert_eq!(clean_name("a/b\\c"), "abc");
        assert_eq!(clean_name("con"), "con_");
        let (o, renamed) = output_path(Path::new("/nonexistent-dir/x.mp4"), "mp4", Some("best play"));
        assert!(o.ends_with("best play.mp4") && !renamed);
        let (o, _) = output_path(Path::new("/nonexistent-dir/x.mp4"), "mkv", Some("  "));
        assert!(o.ends_with("x_clip.mkv"));
    }

    #[test]
    fn parses_ffmpeg_output() {
        let text = "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':\n  Duration: 00:01:02.50, start: 0.000000, bitrate: 8000 kb/s\n  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 7800 kb/s, 59.94 fps, 59.94 tbr, 60k tbn (default)\n  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 160 kb/s (default)\n";
        let p = parse_probe(text, "a.mp4", 1).unwrap();
        assert!((p.duration - 62.5).abs() < 1e-6);
        assert_eq!((p.width, p.height), (1920, 1080));
        assert!((p.fps - 59.94).abs() < 1e-6);
        assert_eq!(p.vcodec, "h264");
        assert!(p.has_audio);
    }

    #[test]
    fn no_target_is_lossless_copy() {
        let p = probe_fixture(1920, 1080, 60.0, 60.0, 100.0);
        assert_eq!(plan(&job(0.0, 10.0, None), &p).unwrap().mode, Mode::Copy);
    }

    #[test]
    fn small_clip_skips_compression() {
        let p = probe_fixture(1920, 1080, 60.0, 60.0, 30.0); // 0.5 MB/s
        assert_eq!(plan(&job(0.0, 10.0, Some(10.0)), &p).unwrap().mode, Mode::Copy);
    }

    #[test]
    fn big_clip_gets_target_plan_with_downscale() {
        let p = probe_fixture(1920, 1080, 60.0, 120.0, 600.0);
        let pl = plan(&job(0.0, 60.0, Some(10.0)), &p).unwrap();
        assert_eq!(pl.mode, Mode::Target);
        // 10 MB over 60 s ≈ 1280 kbps total
        assert!(pl.video_kbps > 1000 && pl.video_kbps < 1300, "{}", pl.video_kbps);
        assert_eq!(pl.height, 720);
        assert!(pl.fps_capped);
    }

    #[test]
    fn impossible_target_errors() {
        let p = probe_fixture(1920, 1080, 60.0, 3600.0, 4000.0);
        assert!(plan(&job(0.0, 3600.0, Some(10.0)), &p).is_err());
    }

    /// End-to-end against a real FFmpeg on PATH: `cargo test -- --ignored`
    #[test]
    #[ignore]
    fn real_exports() {
        let dir = std::env::temp_dir().join("cliptrim-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        let ok = Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=60:duration=30",
                   "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
                   "-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-g", "120", "-c:a", "aac", "-shortest"])
            .arg(&src)
            .status()
            .unwrap()
            .success();
        assert!(ok);
        let p = probe(src.to_str().unwrap()).unwrap();
        println!("probe: {p:?}, {:.1} MB", p.size_bytes as f64 / MB);
        let r = Runner::default();
        let mut log = |st: &str, f: f64| { let _ = (st, f); };

        // Lossless cut
        let out = export(&r, &job(5.0, 15.0, None), &p, &mut log).unwrap();
        let q = probe(out.to_str().unwrap()).unwrap();
        println!("copy: {:.2}s {:.2} MB", q.duration, q.size_bytes as f64 / MB);
        assert!((q.duration - 10.0).abs() < 2.5);

        // Target 5 MB
        let pl = plan(&job(0.0, 20.0, Some(5.0)), &p).unwrap();
        println!("plan: {}", pl.summary);
        assert_eq!(pl.mode, Mode::Target);
        let out = export(&r, &job(0.0, 20.0, Some(5.0)), &p, &mut log).unwrap();
        let q = probe(out.to_str().unwrap()).unwrap();
        println!("target: {:.2}s {:.3} MB {}x{} {}fps", q.duration, q.size_bytes as f64 / MB, q.width, q.height, q.fps);
        assert!(q.size_bytes as f64 <= 5.0 * MB);
        assert!(q.size_bytes as f64 >= 3.5 * MB, "undershot a lot");

        // Exact re-encode
        let mut j = job(3.3, 7.7, None);
        j.exact = true;
        j.mute = true;
        let out = export(&r, &j, &p, &mut log).unwrap();
        let q = probe(out.to_str().unwrap()).unwrap();
        println!("exact: {:.3}s audio={}", q.duration, q.has_audio);
        assert!((q.duration - 4.4).abs() < 0.1);
        assert!(!q.has_audio);

        // Copy that overshoots the target falls back to compressing
        {
            let est = p.size_bytes as f64 * 1.0 / 30.0 / MB; // 1 s
            let t = est / 0.9;
            let j = job(1.9, 2.9, Some(t));
            assert_eq!(plan(&j, &p).unwrap().mode, Mode::Copy);
            let out = export(&r, &j, &p, &mut log).unwrap();
            let sz = std::fs::metadata(&out).unwrap().len() as f64;
            println!("fallback: target {t:.3} MB got {:.3} MB", sz / MB);
            assert!(sz <= t * MB);
        }
        // Snapshot
        let png = snapshot(src.to_str().unwrap(), 4.5).unwrap();
        assert!(png.to_string_lossy().ends_with("_snap_0m04.50s.png"), "{}", png.display());
        let b = std::fs::read(&png).unwrap();
        let be = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
        assert_eq!(&b[1..4], b"PNG");
        assert_eq!((be(16), be(20)), (p.width, p.height));
        let png2 = snapshot(src.to_str().unwrap(), 4.5).unwrap();
        assert!(png2.to_string_lossy().ends_with("_snap_0m04.50s_2.png"));

        // At the very end there is no frame left: the last one is taken
        assert!(snapshot(src.to_str().unwrap(), p.duration).is_ok());

        // Copy + normalize: video copied, audio re-encoded at 48 kHz
        let mut j = job(1.0, 6.0, None);
        j.normalize = true;
        let out = export(&r, &j, &p, &mut log).unwrap();
        let q = probe(out.to_str().unwrap()).unwrap();
        println!("copy+normalize: {:.3}s a={} v={}", q.duration, q.acodec, q.vcodec);
        assert!(q.has_audio);
        assert_eq!(q.acodec, "aac");

        // Target + normalize
        let mut j = job(0.0, 10.0, Some(3.0));
        j.normalize = true;
        let out = export(&r, &j, &p, &mut log).unwrap();
        let q = probe(out.to_str().unwrap()).unwrap();
        assert!(q.has_audio && q.size_bytes as f64 <= 3.0 * MB);

        // Several cuts, lossless: joined length ≈ sum (keyframes every 2 s can add a bit per cut)
        let three = [(2.0, 5.0), (10.0, 14.0), (20.0, 22.5)];
        let mut j = cuts(&three, None);
        j.name = Some("joined lossless".into());
        let out = export(&r, &j, &p, &mut log).unwrap();
        assert!(out.ends_with("joined lossless.mp4"), "{}", out.display());
        let q = probe(out.to_str().unwrap()).unwrap();
        println!("multi copy: {:.3}s a={}", q.duration, q.has_audio);
        assert!(q.duration >= 9.0 && q.duration < 9.5 + 6.5, "{}", q.duration);
        assert!(q.has_audio);

        // Several cuts, exact: frame-accurate joins
        let mut j = cuts(&three, None);
        j.exact = true;
        j.normalize = true;
        let out = export(&r, &j, &p, &mut log).unwrap();
        let q = probe(out.to_str().unwrap()).unwrap();
        println!("multi exact: {:.3}s a={}", q.duration, q.has_audio);
        assert!((q.duration - 9.5).abs() < 0.15, "{}", q.duration);
        assert!(q.has_audio);

        // Several cuts to a target size, muted
        let mut j = cuts(&three, Some(2.0));
        j.mute = true;
        let out = export(&r, &j, &p, &mut log).unwrap();
        let q = probe(out.to_str().unwrap()).unwrap();
        println!("multi target: {:.3}s {:.3} MB {}x{}", q.duration, q.size_bytes as f64 / MB, q.width, q.height);
        assert!((q.duration - 9.5).abs() < 0.15 && q.size_bytes as f64 <= 2.0 * MB && !q.has_audio);

        // Several cuts to a target size, with audio + normalize
        let mut j = cuts(&three, Some(2.0));
        j.normalize = true;
        let out = export(&r, &j, &p, &mut log).unwrap();
        let q = probe(out.to_str().unwrap()).unwrap();
        assert!((q.duration - 9.5).abs() < 0.15 && q.size_bytes as f64 <= 2.0 * MB && q.has_audio);

        // Loudness of the joined cuts (sine at -inf..0 dBFS → some finite LUFS)
        let l = measure_loudness(src.to_str().unwrap(), &[[2.0, 5.0], [10.0, 14.0]], &[], &[]).unwrap();
        println!("loudness: {l} LUFS");
        assert!(l < 0.0 && l > -40.0);

        // Rename keeps the extension and refuses to overwrite
        let renamed = rename(out.to_str().unwrap(), "renamed: clip").unwrap();
        assert!(renamed.ends_with("renamed clip.mp4"));
        assert!(rename(renamed.to_str().unwrap(), "joined lossless").is_err());
    }

    /// Joined replays keep the tracks chosen for each clip: the added clip's second track must be heard.
    #[test]
    #[ignore]
    fn joined_clips_keep_their_tracks() {
        let dir = std::env::temp_dir().join("cliptrim-test-join");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let r = Runner::default();
        let mut log = |st: &str, f: f64| { let _ = (st, f); };
        // first track silent, second one a tone
        let make = |n: &str| {
            let f = dir.join(n);
            assert!(Command::new("ffmpeg")
                .args(["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=3", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
                       "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-map", "0", "-map", "1", "-map", "2", "-t", "3", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac"])
                .arg(&f).status().unwrap().success());
            probe(f.to_str().unwrap()).unwrap()
        };
        let (a, b) = (make("a.mp4"), make("b.mp4"));
        assert_eq!(b.audio_tracks.len(), 2);
        let mut loud = |tracks: Vec<usize>, name: &str| {
            let mut j = job(0.0, 3.0, None);
            j.name = Some(name.into());
            j.parts = vec![Part { probe: b.clone(), segments: vec![[0.0, 3.0]], tracks, levels: vec![] }];
            let out = export(&r, &j, &a, &mut log).unwrap();
            assert!((probe(out.to_str().unwrap()).unwrap().duration - 6.0).abs() < 0.15);
            measure_loudness(out.to_str().unwrap(), &[[3.2, 6.0]], &[], &[]).unwrap_or(-99.0)
        };
        assert!(loud(vec![0], "first only") < -60.0);
        assert!(loud(vec![0, 1], "both") > -40.0);
    }

    /// Odd dimensions (a cropped screen recording): re-encode, target, joined cuts and preview all work.
    #[test]
    #[ignore]
    fn odd_dimensions() {
        let dir = std::env::temp_dir().join("cliptrim-test-odd");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let r = Runner::default();
        let mut log = |st: &str, f: f64| { let _ = (st, f); };
        let odd = dir.join("odd.mkv");
        assert!(Command::new("ffmpeg")
            .args(["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=641x361:rate=30:duration=6", "-c:v", "libx264", "-pix_fmt", "yuv444p", "-crf", "5"])
            .arg(&odd).status().unwrap().success());
        let op = probe(odd.to_str().unwrap()).unwrap();
        assert_eq!((op.width, op.height), (641, 361));
        for (segs, target) in [(vec![(0.0, 5.0)], None), (vec![(0.0, 5.0)], Some(1.0)), (vec![(0.0, 2.0), (3.0, 5.0)], None), (vec![(0.0, 2.0), (3.0, 5.0)], Some(1.0))] {
            let mut j = cuts(&segs, target);
            j.exact = true;
            let q = probe(export(&r, &j, &op, &mut log).unwrap().to_str().unwrap()).unwrap();
            assert_eq!((q.width, q.height), (640, 360));
        }
        let pv = make_preview(&r, &op, false, &[], &[], &mut log).unwrap();
        assert_eq!(probe(pv.to_str().unwrap()).unwrap().height, 360);
        let _ = std::fs::remove_file(pv);
    }
}
