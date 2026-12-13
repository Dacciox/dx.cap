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
    let mut c = Command::new(ffmpeg_path());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c.arg("-hide_banner").arg("-nostdin");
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
    })
}

// ---------------------------------------------------------------- plan

#[derive(Debug, Clone, Deserialize)]
pub struct Job {
    pub start: f64,
    pub end: f64,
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
}

/// Single-pass loudness normalisation to -14 LUFS. loudnorm upsamples to
/// 192 kHz internally, so the output rate is set back to 48 kHz.
fn normalize_args() -> Vec<String> {
    vec![s("-af"), s("loudnorm=I=-14:TP=-1.5:LRA=11"), s("-ar"), s("48000")]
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
    fn encoder(self) -> &'static str {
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
}

pub fn plan(job: &Job, p: &Probe) -> Result<Plan, String> {
    let dur = (job.end.min(p.duration) - job.start.max(0.0)).max(0.0);
    if dur < 0.1 {
        return Err("The selection is too short.".into());
    }
    let has_audio = p.has_audio && !job.mute;
    let copy_est_mb = p.size_bytes as f64 * (dur / p.duration.max(0.001)) / MB;
    let src_kbps = (p.size_bytes as f64 * 8.0 / p.duration.max(0.001) / 1000.0) as u32;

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
    };

    let target = match job.target_mb {
        None => {
            return Ok(if job.exact {
                Plan {
                    mode: Mode::Reencode,
                    est_mb: None,
                    summary: "Re-encode at high quality for a frame-accurate cut.".into(),
                    ..base
                }
            } else {
                Plan {
                    summary: format!(
                        "Lossless cut, no re-encode (~{}). Instant, but the start snaps to the nearest keyframe.",
                        fmt_mb(copy_est_mb)
                    ),
                    ..base
                }
            })
        }
        Some(t) if t > 0.0 => t,
        _ => return Err("Enter a target size above 0 MB.".into()),
    };

    // Already small enough: no need to touch quality.
    if !job.exact && copy_est_mb <= target * 0.95 {
        return Ok(Plan {
            summary: format!(
                "Already fits: lossless cut (~{}), no compression needed.",
                fmt_mb(copy_est_mb)
            ),
            ..base
        });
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

    Ok(Plan {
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
    })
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
}

impl Runner {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(c) = self.child.lock().unwrap().as_mut() {
            let _ = c.kill();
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
        *self.child.lock().unwrap() = Some(child);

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

/// `name_clip.ext`, or `name_clip_2.ext` etc. if that exists.
pub fn output_path(input: &Path, ext: &str) -> PathBuf {
    let dir = input.parent().unwrap_or(Path::new("."));
    let stem = input.file_stem().and_then(|s| s.to_str()).unwrap_or("clip");
    let mut n = 1;
    loop {
        let name = if n == 1 {
            format!("{stem}_clip.{ext}")
        } else {
            format!("{stem}_clip_{n}.{ext}")
        };
        let p = dir.join(name);
        if !p.exists() {
            return p;
        }
        n += 1;
    }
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
    let r = command()
        .args(["-y", "-v", "error", "-ss", &format!("{t:.3}"), "-i", path, "-map", "0:v:0", "-frames:v", "1", "-update", "1"])
        .arg(&out)
        .stdout(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("Could not run FFmpeg: {e}"))?;
    if !out.exists() || std::fs::metadata(&out).map(|m| m.len() == 0).unwrap_or(true) {
        let _ = std::fs::remove_file(&out);
        let err = String::from_utf8_lossy(&r.stderr);
        return Err(err.lines().last().unwrap_or("No frame at this position").to_string());
    }
    Ok(out)
}

pub fn export(runner: &Runner, job: &Job, p: &Probe, progress: Progress) -> Result<PathBuf, String> {
    runner.cancelled.store(false, Ordering::SeqCst);
    let pl = plan(job, p)?;
    let gpu = if job.gpu { detect_gpu() } else { None };
    let input = Path::new(&p.path);
    let dur = pl.duration;

    let mut input_args = vec![s("-y"), s("-ss"), format!("{:.3}", job.start), s("-i"), p.path.clone(), s("-t"), format!("{:.3}", dur)];
    input_args.extend([s("-map"), s("0:v:0")]);
    if p.has_audio && !job.mute {
        input_args.extend([s("-map"), s("0:a:0?")]);
    }

    match pl.mode {
        Mode::Copy => {
            // Keep the original container so any codec combo stays valid.
            let ext = input.extension().and_then(|e| e.to_str()).unwrap_or("mp4").to_lowercase();
            let out = output_path(input, &ext);
            let mut a = input_args;
            if job.mute || !p.has_audio {
                a.extend([s("-c"), s("copy"), s("-an")]);
            } else if job.normalize {
                // Video stays a lossless copy; only the audio is re-encoded.
                a.extend([s("-c:v"), s("copy")]);
                let codec = if ext == "webm" { "libopus" } else { "aac" };
                a.extend([s("-c:a"), s(codec), s("-b:a"), s("192k")]);
                a.extend(normalize_args());
            } else {
                a.extend([s("-c"), s("copy")]);
            }
            a.extend([s("-avoid_negative_ts"), s("make_zero")]);
            if ext == "mp4" || ext == "mov" {
                a.extend([s("-movflags"), s("+faststart")]);
            }
            a.push(out.to_string_lossy().into());
            runner.run(&a, dur, &mut |f| progress("Cutting", f))?;
            Ok(out)
        }
        Mode::Reencode => {
            let out = output_path(input, "mp4");
            let mut a = input_args;
            match gpu {
                Some(g) => {
                    a.extend([s("-c:v"), s(g.encoder()), s("-pix_fmt"), s(g.pix_fmt())]);
                    a.extend(g.quality_args());
                }
                None => a.extend([s("-c:v"), s("libx264"), s("-preset"), s("medium"), s("-crf"), s("18"), s("-pix_fmt"), s("yuv420p")]),
            }
            if p.has_audio && !job.mute {
                a.extend([s("-c:a"), s("aac"), s("-b:a"), s("192k")]);
                if job.normalize {
                    a.extend(normalize_args());
                }
            } else {
                a.push(s("-an"));
            }
            a.extend([s("-movflags"), s("+faststart"), out.to_string_lossy().into()]);
            runner.run(&a, dur, &mut |f| progress(if gpu.is_some() { "Encoding · GPU" } else { "Encoding" }, f))?;
            Ok(out)
        }
        Mode::Target => {
            let out = output_path(input, "mp4");
            let target_bytes = job.target_mb.unwrap_or(0.0) * MB;
            let passlog = std::env::temp_dir().join(format!("cliptrim-{}", std::process::id()));
            let passlog_s: String = passlog.to_string_lossy().into();

            let mut vf = vec![];
            if (pl.width, pl.height) != (p.width, p.height) {
                vf.push(format!("scale={}:{}:flags=lanczos", pl.width, pl.height));
            }
            if pl.fps_capped {
                vf.push(s("fps=30"));
            }
            let video_args = |kbps: u32, pass: u8| {
                if let Some(g) = gpu {
                    let mut v = vec![s("-c:v"), s(g.encoder()), s("-pix_fmt"), s(g.pix_fmt())];
                    v.extend(g.bitrate_args(kbps));
                    if !vf.is_empty() {
                        v.extend([s("-vf"), vf.join(",")]);
                    }
                    return v;
                }
                let mut v = vec![
                    s("-c:v"), s("libx264"), s("-preset"), s("medium"),
                    s("-b:v"), format!("{kbps}k"),
                    s("-pix_fmt"), s("yuv420p"),
                    // Stream-scoped (:v) so the audio encoder doesn't also look for a pass log,
                    // which newer FFmpeg builds do with a bare -pass.
                    s("-pass:v"), pass.to_string(), s("-passlogfile:v"), passlog_s.clone(),
                ];
                if !vf.is_empty() {
                    v.extend([s("-vf"), vf.join(",")]);
                }
                v
            };

            // Pass 1: analysis only (CPU / x264). GPU encodes are a single pass.
            let (p2_start, p2_span) = if gpu.is_some() { (0.0, 1.0) } else { (0.4, 0.6) };
            if gpu.is_none() {
                let mut a1 = input_args.clone();
                a1.extend(video_args(pl.video_kbps, 1));
                a1.extend([s("-an"), s("-f"), s("null"), s("-")]);
                runner.run(&a1, dur, &mut |f| progress("Analyzing · pass 1 of 2", f * 0.4))?;
            }

            // Pass 2, retrying once with a lower bitrate if it overshot.
            let mut kbps = pl.video_kbps;
            let result = (|| {
                for attempt in 0..2 {
                    let mut a2 = input_args.clone();
                    a2.extend(video_args(kbps, 2));
                    if pl.audio_kbps > 0 {
                        a2.extend([s("-c:a"), s("aac"), s("-b:a"), format!("{}k", pl.audio_kbps)]);
                        if job.normalize {
                            a2.extend(normalize_args());
                        }
                    } else {
                        a2.push(s("-an"));
                    }
                    a2.extend([s("-movflags"), s("+faststart"), out.to_string_lossy().into()]);
                    let label = match (attempt, gpu.is_some()) {
                        (0, false) => "Encoding · pass 2 of 2",
                        (0, true) => "Encoding · GPU",
                        _ => "Re-encoding a bit smaller",
                    };
                    runner.run(&a2, dur, &mut |f| progress(label, p2_start + f * p2_span))?;

                    let size = std::fs::metadata(&out).map(|m| m.len() as f64).unwrap_or(0.0);
                    if size <= target_bytes || attempt == 1 {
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

/// Make a copy the built-in player can play. Exports always use the original.
/// `remux`: copy the video stream into a fresh MP4 (seconds, full quality); fixes
/// files whose container the player chokes on. Otherwise re-encode to H.264,
/// on the GPU when available.
pub fn make_preview(runner: &Runner, p: &Probe, remux: bool, progress: Progress) -> Result<PathBuf, String> {
    runner.cancelled.store(false, Ordering::SeqCst);
    let kind = if remux { "remux" } else { "h264" };
    let out = std::env::temp_dir().join(format!(
        "cliptrim-preview-{:x}-{kind}.mp4",
        hash(&format!("{}{}", p.path, p.size_bytes))
    ));
    if out.exists() {
        return Ok(out);
    }
    let tmp = out.with_extension("part.mp4");
    let mut a = vec![s("-y"), s("-i"), p.path.clone(), s("-map"), s("0:v:0"), s("-map"), s("0:a:0?")];
    if remux {
        a.extend([s("-c:v"), s("copy")]);
    } else {
        match detect_gpu() {
            Some(g) => {
                a.extend([s("-vf"), s("scale=-2:'min(1080,ih)'"), s("-c:v"), s(g.encoder()), s("-pix_fmt"), s(g.pix_fmt())]);
                a.extend(g.quality_args());
            }
            None => a.extend([
                s("-vf"), s("scale=-2:'min(720,ih)'"),
                s("-c:v"), s("libx264"), s("-preset"), s("veryfast"), s("-crf"), s("22"), s("-pix_fmt"), s("yuv420p"),
            ]),
        }
        a.extend([s("-g"), s("30")]);
    }
    if p.acodec == "aac" {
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
        }
    }

    fn job(start: f64, end: f64, target: Option<f64>) -> Job {
        Job { start, end, target_mb: target, exact: false, mute: false, gpu: false, normalize: false }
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

        // Snapshot
        let png = snapshot(src.to_str().unwrap(), 4.5).unwrap();
        assert!(png.to_string_lossy().ends_with("_snap_0m04.50s.png"), "{}", png.display());
        let b = std::fs::read(&png).unwrap();
        let be = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
        assert_eq!(&b[1..4], b"PNG");
        assert_eq!((be(16), be(20)), (p.width, p.height));
        let png2 = snapshot(src.to_str().unwrap(), 4.5).unwrap();
        assert!(png2.to_string_lossy().ends_with("_snap_0m04.50s_2.png"));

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
    }
}
