//! Runtime configuration profile carrier (AGPL-3.0-only).
//!
//! Stores non-proprietary UI/directory prefetch parameters and an opaque map of
//! optional scalar engine parameter overrides persisted in `<profile>/runtime-tuning.json`.
//! Any engine-specific interpretation, default thresholds, and dynamic tuning algorithms
//! live inside the active transfer engine implementation.

use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::Path;

const TUNING_FILENAME: &str = "runtime-tuning.json";
const MAX_OVERRIDE_KEYS: usize = 32;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TuningProfile {
    /// Monotonically increasing remote profile revision (0 = built-in defaults).
    pub version: u64,
    /// Negative cache TTL (ms) for failed `fs.dirDetail` calls in the renderer.
    pub dir_detail_neg_cache_ms: u64,
    /// Background `fs.dirDetail` prefetch concurrency in the renderer.
    pub dir_detail_concurrency: u32,
    /// Opaque scalar overrides passed through to the active transfer engine adapter.
    #[serde(flatten)]
    pub engine_overrides: Map<String, Value>,
}

impl Default for TuningProfile {
    fn default() -> Self {
        Self {
            version: 0,
            dir_detail_neg_cache_ms: 300_000,
            dir_detail_concurrency: 2,
            engine_overrides: Map::new(),
        }
    }
}

fn is_safe_override_key(k: &str) -> bool {
    !k.is_empty()
        && k.len() <= 48
        && !matches!(k, "version" | "dirDetailNegCacheMs" | "dirDetailConcurrency")
        && k.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_safe_override_val(v: &Value) -> bool {
    matches!(v, Value::Bool(_) | Value::Number(_))
        || v.as_str().is_some_and(|s| s.len() <= 64)
}

impl TuningProfile {
    /// Clamp general UI/prefetch parameters and filter opaque engine overrides to bounded scalars.
    pub fn sanitized(mut self) -> Self {
        self.dir_detail_neg_cache_ms = self.dir_detail_neg_cache_ms.clamp(10_000, 3_600_000);
        self.dir_detail_concurrency = self.dir_detail_concurrency.clamp(1, 4);
        let mut clean = Map::new();
        for (k, v) in self.engine_overrides {
            if clean.len() >= MAX_OVERRIDE_KEYS {
                break;
            }
            if is_safe_override_key(&k) && is_safe_override_val(&v) {
                clean.insert(k, v);
            }
        }
        self.engine_overrides = clean;
        self
    }

    pub fn from_patch(base: &Self, patch: &Value) -> Result<Self> {
        let obj = patch
            .as_object()
            .ok_or_else(|| Error::new("INVALID_ARG", "热配置必须为 JSON 对象"))?;
        let mut next = base.clone();
        if let Some(v) = obj.get("version") {
            next.version = v
                .as_u64()
                .ok_or_else(|| Error::new("INVALID_ARG", "热配置 version 字段无效"))?;
        }
        if let Some(v) = obj.get("dirDetailNegCacheMs") {
            next.dir_detail_neg_cache_ms = v
                .as_u64()
                .ok_or_else(|| Error::new("INVALID_ARG", "热配置 dirDetailNegCacheMs 字段无效"))?;
        }
        if let Some(v) = obj.get("dirDetailConcurrency") {
            let n = v
                .as_u64()
                .ok_or_else(|| Error::new("INVALID_ARG", "热配置 dirDetailConcurrency 字段无效"))?;
            next.dir_detail_concurrency = n.min(u32::MAX as u64) as u32;
        }
        for (k, v) in obj {
            if is_safe_override_key(k) && is_safe_override_val(v) {
                if next.engine_overrides.len() < MAX_OVERRIDE_KEYS
                    || next.engine_overrides.contains_key(k)
                {
                    next.engine_overrides.insert(k.clone(), v.clone());
                }
            }
        }
        Ok(next.sanitized())
    }

    pub fn load_from_dir(profile_dir: &Path) -> Self {
        let path = profile_dir.join(TUNING_FILENAME);
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            return Self::default();
        };
        if !meta.file_type().is_file() || meta.len() > 64 * 1024 {
            return Self::default();
        }
        let Ok(bytes) = std::fs::read(&path) else {
            return Self::default();
        };
        serde_json::from_slice::<Self>(&bytes)
            .map(Self::sanitized)
            .unwrap_or_default()
    }

    pub fn save_to_dir(&self, profile_dir: &Path) -> Result<()> {
        use std::io::Write;
        std::fs::create_dir_all(profile_dir)
            .map_err(|_| Error::new("LOCAL_IO", "无法创建热配置目录"))?;
        let path = profile_dir.join(TUNING_FILENAME);
        let tmp = profile_dir.join(format!(".{TUNING_FILENAME}.{}.tmp", uuid::Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(self)
            .map_err(|_| Error::new("SYSTEM", "热配置编码失败"))?;
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts
                .open(&tmp)
                .map_err(|_| Error::new("LOCAL_IO", "无法写入热配置临时文件"))?;
            f.write_all(&bytes)
                .and_then(|_| f.sync_all())
                .map_err(|_| Error::new("LOCAL_IO", "写入热配置失败"))?;
        }
        if crate::store::atomic_rename_with_retry(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(Error::new("LOCAL_IO", "保存热配置文件失败"));
        }
        Ok(())
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or_else(|_| json!({}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tuning_profile_clamps_general_fields_preserves_scalar_overrides_and_persists() {
        let base = TuningProfile::default();
        let patched = TuningProfile::from_patch(
            &base,
            &json!({
                "version": 7,
                "dirDetailNegCacheMs": 500,
                "dirDetailConcurrency": 99,
                "customEngineFlag": true,
                "nestedIgnored": { "a": 1 }
            }),
        )
        .unwrap();
        assert_eq!(patched.version, 7);
        assert_eq!(patched.dir_detail_neg_cache_ms, 10_000);
        assert_eq!(patched.dir_detail_concurrency, 4);
        assert_eq!(patched.engine_overrides.get("customEngineFlag"), Some(&json!(true)));
        assert!(!patched.engine_overrides.contains_key("nestedIgnored"));

        let dir = tempfile::tempdir().unwrap();
        patched.save_to_dir(dir.path()).unwrap();
        let loaded = TuningProfile::load_from_dir(dir.path());
        assert_eq!(loaded, patched);
    }
}
