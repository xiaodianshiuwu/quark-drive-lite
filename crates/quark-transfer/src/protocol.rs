//! Cross-platform filename/path sanitization and HTTP Content-Range parsing (AGPL-3.0-only).

use crate::manager::{err, Result};
use unicode_normalization::UnicodeNormalization;

pub(crate) fn is_windows_reserved_name(name: &str) -> bool {
    let first = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    ["CON", "PRN", "AUX", "NUL"].contains(&first.as_str())
        || ((first.starts_with("COM") || first.starts_with("LPT"))
            && first.len() == 4
            && matches!(first.as_bytes()[3], b'1'..=b'9'))
}

pub fn safe_name(input: &str) -> String {
    let mut name: String = input
        .nfc()
        .map(|c| {
            if c.is_control() || "\\/:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    name = name.trim().trim_end_matches(['.', ' ']).into();
    if name.is_empty() || name.chars().all(|c| c == '.') {
        name = "未命名文件".into();
    }
    if is_windows_reserved_name(&name) {
        name = format!("_{name}");
    }
    if name.len() > 180 {
        let ext = std::path::Path::new(&name)
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| trim_utf8(s, 19).trim_end_matches(['.', ' ']))
            .filter(|s| !s.is_empty())
            .map(|s| format!(".{s}"))
            .unwrap_or_default();
        let stem = if ext.is_empty() {
            name.as_str()
        } else {
            name.rsplit_once('.').map(|(s, _)| s).unwrap_or(&name)
        };
        let mut trimmed_stem = trim_utf8(stem, 180usize.saturating_sub(ext.len()))
            .trim_end_matches(['.', ' '])
            .to_string();
        if trimmed_stem.is_empty() {
            trimmed_stem = "file".into();
        }
        name = format!("{trimmed_stem}{ext}");
        if is_windows_reserved_name(&name) {
            name = format!("_{name}");
        }
    }
    name
}

pub fn safe_dir_segment(input: &str) -> String {
    let mut name: String = input
        .nfc()
        .map(|c| {
            if c.is_control() || "\\/:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    name = name.trim().trim_end_matches(['.', ' ']).into();
    if name.is_empty() || name.chars().all(|c| c == '.') {
        name = "未命名文件夹".into();
    }
    if is_windows_reserved_name(&name) {
        name = format!("_{name}");
    }
    if name.len() > 100 {
        name = trim_utf8(&name, 100)
            .trim_end_matches(['.', ' '])
            .to_string();
        if name.is_empty() {
            name = "未命名文件夹".into();
        }
        if is_windows_reserved_name(&name) {
            name = format!("_{name}");
        }
    }
    name
}

pub fn join_safe_rel_dir(base: &std::path::Path, segments: &[String]) -> Result<std::path::PathBuf> {
    if !base.is_absolute() {
        return Err(err("INVALID_ARG", "下载根目录必须是绝对路径"));
    }
    if segments.len() > 32 {
        return Err(err("INVALID_ARG", "下载目录层级过深（最多支持 32 级子目录）"));
    }
    let mut out = base.to_path_buf();
    for raw in segments {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let seg = safe_dir_segment(trimmed);
        out.push(seg);
    }
    if !out.starts_with(base) {
        return Err(err("INVALID_ARG", "下载子目录路径无效"));
    }
    Ok(out)
}

fn trim_utf8(s: &str, n: usize) -> &str {
    let mut end = s.len().min(n);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

#[allow(dead_code)]
pub fn content_range(value: &str) -> Option<(u64, u64, u64)> {
    let value = value.strip_prefix("bytes ")?;
    let (range, total) = value.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    Some((start.parse().ok()?, end.parse().ok()?, total.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_names_and_content_range_are_sanitized() {
        assert_eq!(safe_name("../CON.txt"), ".._CON.txt");
        assert_eq!(safe_name("CON.txt"), "_CON.txt");
        assert_eq!(
            content_range("bytes 0-1048575/5000000"),
            Some((0, 1048575, 5000000))
        );
        assert_eq!(content_range("bytes */5000000"), None);
    }

    #[test]
    fn safe_rel_dir_sanitizes_windows_chars_reserved_names_and_traversal() {
        let base = std::env::temp_dir().join("qdl-base");
        let joined = join_safe_rel_dir(
            &base,
            &[
                "2026/Q1:报表*?".into(),
                "..".into(),
                "CON".into(),
                "trailing. ".into(),
            ],
        )
        .unwrap();
        assert!(joined.starts_with(&base));
        let rel: Vec<String> = joined
            .strip_prefix(&base)
            .unwrap()
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            rel,
            vec!["2026_Q1_报表__", "未命名文件夹", "_CON", "trailing"]
        );
        let too_deep: Vec<String> = (0..33).map(|i| format!("d{i}")).collect();
        assert_eq!(
            join_safe_rel_dir(&base, &too_deep).unwrap_err().code,
            "INVALID_ARG"
        );
    }
}
