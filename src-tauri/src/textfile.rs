//! Reading and writing plain text files for the built-in text editor, keeping the file's own encoding
//! (UTF-8 with or without BOM, UTF-16, or old Windows-1252 text) and line endings so saving never rewrites them.

use serde::Serialize;
use std::time::UNIX_EPOCH;

/// Files above this size are not opened in the built-in editor.
pub const MAX_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Serialize)]
pub struct TextFile {
    /// Line endings are always "\n" here; `eol` remembers what the file used.
    pub text: String,
    /// "utf-8", "utf-8-bom", "utf-16le", "utf-16be" or "windows-1252".
    pub encoding: String,
    /// "crlf" or "lf".
    pub eol: String,
    pub size: u64,
    pub mtime: f64,
}

#[derive(Serialize)]
pub struct Saved {
    pub encoding: String,
    pub size: u64,
    pub mtime: f64,
}

const CP1252: [u16; 32] = [
    0x20AC, 0, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017D, 0, 0, 0x2018, 0x2019, 0x201C,
    0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0, 0x017E, 0x0178,
];

fn from_cp1252(b: u8) -> char {
    if (0x80..0xA0).contains(&b) {
        let u = CP1252[(b - 0x80) as usize];
        if u != 0 {
            return char::from_u32(u as u32).unwrap_or('\u{fffd}');
        }
    }
    b as char
}

fn to_cp1252(c: char) -> Option<u8> {
    let u = c as u32;
    if u < 0x80 || (0xA0..0x100).contains(&u) {
        return Some(u as u8);
    }
    CP1252.iter().position(|&x| x != 0 && x as u32 == u).map(|i| 0x80 + i as u8)
}

fn utf16(bytes: &[u8], le: bool) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) })
        .collect();
    String::from_utf16_lossy(&units)
}

/// Bytes -> (text with "\n" line endings, encoding name, line ending name).
pub fn decode(bytes: &[u8]) -> (String, &'static str, &'static str) {
    let (raw, enc): (String, &'static str) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (String::from_utf8_lossy(&bytes[3..]).into_owned(), "utf-8-bom")
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        (utf16(&bytes[2..], true), "utf-16le")
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        (utf16(&bytes[2..], false), "utf-16be")
    } else {
        match std::str::from_utf8(bytes) {
            Ok(s) => (s.to_string(), "utf-8"),
            Err(_) => (bytes.iter().map(|&b| from_cp1252(b)).collect(), "windows-1252"),
        }
    };
    let crlf = raw.matches("\r\n").count();
    let lf = raw.matches('\n').count() - crlf;
    if crlf > 0 && crlf >= lf {
        (raw.replace("\r\n", "\n"), enc, "crlf")
    } else {
        (raw, enc, "lf")
    }
}

/// Text with "\n" line endings -> bytes in the given encoding and line ending. Returns the encoding actually used
/// (Windows-1252 text that now holds characters it cannot store is saved as UTF-8 instead).
pub fn encode(text: &str, encoding: &str, eol: &str) -> (Vec<u8>, &'static str) {
    let body = if eol == "crlf" { text.replace('\n', "\r\n") } else { text.to_string() };
    match encoding {
        "utf-8-bom" => {
            let mut v = vec![0xEF, 0xBB, 0xBF];
            v.extend_from_slice(body.as_bytes());
            (v, "utf-8-bom")
        }
        "utf-16le" => {
            let mut v = vec![0xFF, 0xFE];
            for u in body.encode_utf16() {
                v.extend_from_slice(&u.to_le_bytes());
            }
            (v, "utf-16le")
        }
        "utf-16be" => {
            let mut v = vec![0xFE, 0xFF];
            for u in body.encode_utf16() {
                v.extend_from_slice(&u.to_be_bytes());
            }
            (v, "utf-16be")
        }
        "windows-1252" => {
            let mapped: Option<Vec<u8>> = body.chars().map(to_cp1252).collect();
            match mapped {
                Some(v) => (v, "windows-1252"),
                None => (body.into_bytes(), "utf-8"),
            }
        }
        _ => (body.into_bytes(), "utf-8"),
    }
}

fn mtime_ms(md: &std::fs::Metadata) -> f64 {
    md.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

pub fn read(path: &str) -> Result<TextFile, String> {
    let md = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if md.len() > MAX_BYTES {
        return Err(format!("This file is {:.1} MB, too large for the built-in editor (limit {} MB).", md.len() as f64 / 1048576.0, MAX_BYTES / 1048576));
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    if bytes.iter().take(8192).any(|&b| b == 0) && !(bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF])) {
        return Err("This looks like a binary file, not text.".into());
    }
    let (text, enc, eol) = decode(&bytes);
    Ok(TextFile { text, encoding: enc.into(), eol: eol.into(), size: md.len(), mtime: mtime_ms(&md) })
}

pub fn write(path: &str, text: &str, encoding: &str, eol: &str) -> Result<Saved, String> {
    let (bytes, enc) = encode(text, encoding, eol);
    // Write beside the file and swap it in, so a crash or a full disk can't leave a half-written text file.
    let tmp = format!("{path}.dxsave");
    let swapped = std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, path).is_ok();
    if !swapped {
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(path, &bytes).map_err(|e| format!("Can't write {path}: {e}"))?;
    }
    let md = std::fs::metadata(path).map_err(|e| e.to_string())?;
    Ok(Saved { encoding: enc.into(), size: md.len(), mtime: mtime_ms(&md) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_crlf_round_trip() {
        let src = "a\r\nb\r\n".as_bytes();
        let (t, enc, eol) = decode(src);
        assert_eq!((t.as_str(), enc, eol), ("a\nb\n", "utf-8", "crlf"));
        assert_eq!(encode(&t, enc, eol).0, src);
    }

    #[test]
    fn bom_and_utf16() {
        let (t, enc, _) = decode(&[0xEF, 0xBB, 0xBF, b'h', b'i']);
        assert_eq!((t.as_str(), enc), ("hi", "utf-8-bom"));
        let bytes = encode("hé\n", "utf-16le", "lf").0;
        let (t, enc, _) = decode(&bytes);
        assert_eq!((t.as_str(), enc), ("hé\n", "utf-16le"));
        let bytes = encode("hé", "utf-16be", "lf").0;
        assert_eq!(decode(&bytes).0, "hé");
    }

    #[test]
    fn old_ansi_text() {
        let src = [b'c', b'a', b'f', 0xE9, b' ', 0x80]; // café €
        let (t, enc, _) = decode(&src);
        assert_eq!((t.as_str(), enc), ("café €", "windows-1252"));
        assert_eq!(encode(&t, enc, "lf").0, src);
        // a character it cannot hold -> falls back to UTF-8 rather than losing it
        let (b, used) = encode("日本", "windows-1252", "lf");
        assert_eq!((used, b), ("utf-8", "日本".as_bytes().to_vec()));
    }

    #[test]
    fn mixed_endings_prefer_the_majority() {
        assert_eq!(decode(b"a\nb\nc\r\n").2, "lf");
        assert_eq!(decode(b"a\r\nb\r\nc\n").2, "crlf");
        assert_eq!(decode(b"no newline").2, "lf");
    }
}
