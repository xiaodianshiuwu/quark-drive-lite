use quark_core::{Error, Result};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

const LOCATOR: &str = "profile-location.json";
const SELECTOR_LOCK: &str = "profile-location.lock";
const APP_LOCK: &str = "app.lock";

pub struct ProfileLocation {
    default: PathBuf,
    settings: Option<PathBuf>,
    active: PathBuf,
    pending: Mutex<Option<PathBuf>>,
    warning: Mutex<Option<String>>,
    _selector_lock: Option<File>,
}

impl ProfileLocation {
    pub fn open(default: PathBuf, config: PathBuf, override_path: Option<PathBuf>) -> Result<Self> {
        if let Some(active) = override_path {
            return Ok(Self {
                default,
                settings: None,
                active,
                pending: Mutex::new(None),
                warning: Mutex::new(None),
                _selector_lock: None,
            });
        }
        fs::create_dir_all(&config).map_err(io_error)?;
        let selector_lock = lock(&config.join(SELECTOR_LOCK))?;
        let settings = config.join(LOCATOR);
        let record = match fs::symlink_metadata(&settings) {
            Ok(meta) if meta.is_file() && !link(&meta) && meta.len() <= 64 * 1024 => {
                let record: Value = serde_json::from_slice(&fs::read(&settings).map_err(io_error)?)
                    .map_err(|_| error("资料目录配置损坏"))?;
                if !record.is_object()
                    || !["active", "pending"].iter().all(|field| {
                        record[*field].is_null()
                            || record[*field]
                                .as_str()
                                .is_some_and(|s| Path::new(s).is_absolute())
                    })
                {
                    return Err(error("资料目录配置损坏"));
                }
                record
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
            _ => return Err(error("资料目录配置不是有效的本机文件")),
        };
        let active = record["active"]
            .as_str()
            .map(PathBuf::from)
            .unwrap_or_else(|| default.clone());
        if record["active"].is_string() {
            let meta = fs::symlink_metadata(&active)
                .map_err(|_| error("自选资料目录不可访问，请重新连接所在磁盘"))?;
            if !meta.is_dir() || link(&meta) {
                return Err(error("自选资料目录已变更，请恢复原目录后启动"));
            }
        }
        Ok(Self {
            default,
            settings: Some(settings),
            active,
            pending: Mutex::new(record["pending"].as_str().map(PathBuf::from)),
            warning: Mutex::new(None),
            _selector_lock: Some(selector_lock),
        })
    }

    pub fn path(&self) -> &Path {
        &self.active
    }

    pub fn info(&self) -> Value {
        json!({
            "active":self.active, "default":self.default, "managed":self.settings.is_some(),
            "pending":*self.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner),
            "warning":*self.warning.lock().unwrap_or_else(std::sync::PoisonError::into_inner),
        })
    }

    pub fn schedule(&self, target: Option<&Path>) -> Result<()> {
        if self.settings.is_none() {
            return Err(error("当前由环境变量指定资料目录"));
        }
        let target = target.map(|p| self.validate_target(p)).transpose()?;
        let mut pending = self.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.save(&self.active, target.as_deref())?;
        *pending = target;
        *self.warning.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        Ok(())
    }

    /// The old profile's instance lock is held for the complete copy and switch.
    pub fn has_pending(&self) -> bool {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }

    pub fn defer_pending(&self, reason: &str) {
        *self
            .warning
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(reason.to_string());
    }

    pub fn apply_pending(&mut self, active_lock: File) -> File {
        let pending = self.pending.get_mut().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        let Some(target) = pending else {
            return active_lock;
        };
        #[cfg(windows)]
        cleanup_incomplete_windows_target(&target);
        match self.copy_and_apply(&target) {
            Ok(target_lock) => {
                self.active = target;
                *self.pending.get_mut().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
                target_lock
            }
            Err(err) => {
                *self.warning.get_mut().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(err.message);
                active_lock
            }
        }
    }

    fn copy_and_apply(&self, requested: &Path) -> Result<File> {
        let target = self.validate_target(requested)?;
        let target_lock = self.copy_profile(&target)?;
        if let Err(e) = self.save(&target, None) {
            drop(target_lock);
            #[cfg(windows)]
            cleanup_target_after_abort(&target);
            return Err(e);
        }
        Ok(target_lock)
    }

    #[cfg(not(windows))]
    fn copy_profile(&self, target: &Path) -> Result<File> {
        use std::os::unix::fs::PermissionsExt;
        let parent = target.parent().ok_or_else(|| error("请选择普通资料目录"))?;
        let mut builder = tempfile::Builder::new();
        builder
            .prefix(".qdl-profile-copy-")
            .permissions(fs::Permissions::from_mode(0o700));
        let stage = builder.tempdir_in(parent).map_err(io_error)?;
        fs::set_permissions(stage.path(), fs::Permissions::from_mode(0o700)).map_err(io_error)?;
        copy_tree(&self.active, stage.path(), true)?;
        // remove_dir succeeds only if the selected destination remains empty.
        fs::remove_dir(target).map_err(io_error)?;
        fs::rename(stage.path(), target).map_err(io_error)?;
        let _ = stage.keep();
        let _ = fs::set_permissions(target, fs::Permissions::from_mode(0o700));
        lock(&target.join(APP_LOCK))
    }

    #[cfg(windows)]
    fn copy_profile(&self, target: &Path) -> Result<File> {
        // Stage inside target so Windows ACL inheritance applies, while leaving target top-level retryable on failure (X03).
        let sentinel = target.join(WINDOWS_MIGRATION_SENTINEL);
        fs::write(&sentinel, b"migrating").map_err(io_error)?;
        let target_lock = match lock(&target.join(APP_LOCK)) {
            Ok(f) => f,
            Err(e) => {
                let _ = fs::remove_file(&sentinel);
                return Err(e);
            }
        };
        let stage = match tempfile::Builder::new()
            .prefix(".qdl-profile-stage-")
            .tempdir_in(target)
        {
            Ok(dir) => dir,
            Err(e) => {
                drop(target_lock);
                cleanup_target_after_abort(target);
                return Err(io_error(e));
            }
        };
        if let Err(e) = copy_tree(&self.active, stage.path(), true)
            .and_then(|_| move_stage_entries_into(stage.path(), target))
        {
            drop(stage);
            drop(target_lock);
            cleanup_target_after_abort(target);
            return Err(e);
        }
        let _ = stage.close();
        let _ = fs::remove_file(&sentinel);
        Ok(target_lock)
    }

    fn validate_target(&self, path: &Path) -> Result<PathBuf> {
        if !path.is_absolute() || path.to_str().is_none() {
            return Err(error("请选择可访问的绝对目录"));
        }
        let meta = fs::symlink_metadata(path).map_err(io_error)?;
        if !meta.is_dir() || link(&meta) {
            return Err(error("请选择普通目录"));
        }
        let target = path.canonicalize().map_err(io_error)?;
        let current = self.active.canonicalize().map_err(io_error)?;
        if target.starts_with(&current) || current.starts_with(&target) {
            return Err(error("资料目录不能与当前目录重合或互相嵌套"));
        }
        if fs::read_dir(&target).map_err(io_error)?.next().is_some() {
            return Err(error("请选择空目录，已有文件不会被覆盖"));
        }
        Ok(target)
    }

    fn save(&self, active: &Path, pending: Option<&Path>) -> Result<()> {
        let path = self
            .settings
            .as_ref()
            .ok_or_else(|| error("资料目录不可更改"))?;
        let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(io_error)?;
        let active = (active != self.default).then_some(active);
        serde_json::to_writer(&mut file, &json!({"active":active,"pending":pending}))
            .map_err(|_| error("资料目录配置无法保存"))?;
        file.flush().map_err(io_error)?;
        file.as_file().sync_all().map_err(io_error)?;
        file.persist(path).map_err(|e| io_error(e.error))?;
        Ok(())
    }
}

pub fn lock(path: &Path) -> Result<File> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if !meta.is_file() || link(&meta) {
            return Err(error("资料锁路径不是普通文件"));
        }
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path).map_err(io_error)?;
    fs2::FileExt::try_lock_exclusive(&file).map_err(|e| {
        if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() {
            Error::new("PROFILE_IN_USE", "资料目录正在使用")
        } else {
            io_error(e)
        }
    })?;
    Ok(file)
}

fn link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

fn copy_tree(source: &Path, target: &Path, root: bool) -> Result<()> {
    for entry in fs::read_dir(source).map_err(io_error)? {
        let entry = entry.map_err(io_error)?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if root
            && ([APP_LOCK, LOCATOR, SELECTOR_LOCK, "update-result.txt"]
                .iter()
                .any(|item| &name == item)
                || name_str.starts_with("qdl-package-")
                || name_str.starts_with("qdl-update-"))
        {
            continue;
        }
        let meta = fs::symlink_metadata(entry.path()).map_err(io_error)?;
        if link(&meta) {
            return Err(error("资料目录含符号链接，未完成迁移"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileTypeExt;
            if meta.file_type().is_socket() && name == "bridge.sock" {
                continue;
            }
        }
        let destination = target.join(&name);
        if meta.is_dir() {
            fs::create_dir(&destination).map_err(io_error)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&destination, fs::Permissions::from_mode(0o700)).map_err(io_error)?;
            }
            copy_tree(&entry.path(), &destination, false)?;
        } else if meta.is_file() {
            if source.file_name().is_some_and(|name| name == "agent") && name == "bridge.json" {
                continue; // Agent recreates its local, profile-specific endpoint.
            }
            copy_file(&entry.path(), &destination)?;
        } else {
            return Err(error("资料目录含非普通文件，未完成迁移"));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn copy_file(source: &Path, destination: &Path) -> Result<()> {
    fs::copy(source, destination).map_err(io_error)?;
    File::open(destination)
        .and_then(|f| f.sync_all())
        .map_err(io_error)?;
    Ok(())
}

#[cfg(windows)]
fn copy_file(source: &Path, destination: &Path) -> Result<()> {
    let mut input = File::open(source).map_err(io_error)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(io_error)?;
    std::io::copy(&mut input, &mut output).map_err(io_error)?;
    output.sync_all().map_err(io_error)?;
    Ok(())
}

#[cfg(windows)]
const WINDOWS_MIGRATION_SENTINEL: &str = ".qdl-migration-incomplete";

#[cfg(windows)]
fn move_stage_entries_into(stage: &Path, target: &Path) -> Result<()> {
    for entry in fs::read_dir(stage).map_err(io_error)? {
        let entry = entry.map_err(io_error)?;
        fs::rename(entry.path(), target.join(entry.file_name())).map_err(io_error)?;
    }
    Ok(())
}

#[cfg(windows)]
fn cleanup_target_after_abort(target: &Path) {
    let sentinel = target.join(WINDOWS_MIGRATION_SENTINEL);
    if !sentinel.exists() {
        return;
    }
    if let Ok(entries) = fs::read_dir(target) {
        for entry in entries.flatten() {
            let p = entry.path();
            let _ = if entry.file_type().is_ok_and(|t| t.is_dir()) {
                fs::remove_dir_all(p)
            } else {
                fs::remove_file(p)
            };
        }
    }
}

#[cfg(windows)]
fn cleanup_incomplete_windows_target(target: &Path) {
    cleanup_target_after_abort(target);
}

fn error(message: &str) -> Error {
    Error::new("PROFILE_LOCATION", message)
}
fn io_error(e: std::io::Error) -> Error {
    error(&format!(
        "访问资料目录失败（{}）",
        e.raw_os_error().unwrap_or_default()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn migration_copies_encrypted_profile_and_holds_the_new_instance_lock() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("default");
        let config = dir.path().join("config");
        let target = dir.path().join("new data");
        fs::create_dir(&target).unwrap();
        let core = quark_core::Core::open(&original).unwrap();
        core.call("settings.set", json!({"downloadParallel":7}))
            .await
            .unwrap();
        let lockfile = lock(&original.join(APP_LOCK)).unwrap();
        let location = ProfileLocation::open(original.clone(), config.clone(), None).unwrap();
        location.schedule(Some(&target)).unwrap();
        assert_eq!(location.path(), original);
        assert!(location.info()["pending"].is_string());
        assert_eq!(
            ProfileLocation::open(original.clone(), config.clone(), None)
                .err()
                .unwrap()
                .code,
            "PROFILE_IN_USE"
        );
        drop(location);
        drop(core);

        let mut location = ProfileLocation::open(original.clone(), config.clone(), None).unwrap();
        let _target_lock = location.apply_pending(lockfile);
        assert_eq!(location.path(), target.canonicalize().unwrap());
        assert!(location.info()["pending"].is_null());
        assert_eq!(
            fs::read(original.join("session.bin")).unwrap(),
            fs::read(target.join("session.bin")).unwrap()
        );
        let moved = quark_core::Core::open(&target).unwrap();
        assert_eq!(moved.settings()["downloadParallel"], 7);
        assert_eq!(
            lock(&target.join(APP_LOCK)).unwrap_err().code,
            "PROFILE_IN_USE"
        );
        drop(location);
        assert_eq!(
            ProfileLocation::open(original, config, None)
                .unwrap()
                .path(),
            target.canonicalize().unwrap()
        );
    }

    #[test]
    fn changed_destination_and_cancel_preserve_both_directories() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original");
        let target = dir.path().join("target");
        fs::create_dir(&original).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(original.join("data"), b"original data").unwrap();
        let mut location =
            ProfileLocation::open(original.clone(), dir.path().join("config"), None).unwrap();
        assert!(location.schedule(Some(&original)).is_err());
        location.schedule(Some(&target)).unwrap();
        fs::write(target.join("existing"), b"unrelated data").unwrap();
        let _original_lock = location.apply_pending(lock(&original.join(APP_LOCK)).unwrap());
        assert_eq!(location.path(), original);
        assert!(location.info()["warning"].is_string());
        assert_eq!(
            fs::read(target.join("existing")).unwrap(),
            b"unrelated data"
        );
        assert_eq!(fs::read(original.join("data")).unwrap(), b"original data");
        location.schedule(None).unwrap();
        assert!(location.info()["pending"].is_null());
    }

    #[cfg(unix)]
    #[test]
    fn migration_rejects_symbolic_link_without_writing_destination() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original");
        let target = dir.path().join("target");
        let external = dir.path().join("external");
        fs::create_dir(&original).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(&external, b"external data").unwrap();
        std::os::unix::fs::symlink(&external, original.join("link")).unwrap();
        let mut location =
            ProfileLocation::open(original.clone(), dir.path().join("config"), None).unwrap();
        location.schedule(Some(&target)).unwrap();
        let _original_lock = location.apply_pending(lock(&original.join(APP_LOCK)).unwrap());
        assert_eq!(location.path(), original);
        assert!(location.info()["warning"].is_string());
        assert!(fs::read_dir(&target).unwrap().next().is_none());
        assert_eq!(fs::read(external).unwrap(), b"external data");
    }
}
