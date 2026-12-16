//! Optional product features and their existing persisted settings keys.
use crate::{Error, Result};
use serde_json::{json, Value};
use std::future::Future;
use tokio::sync::{watch, RwLock, RwLockReadGuard};

#[derive(Clone, Copy)]
pub enum Feature {
    Share,
    Clipboard,
    Archive,
    TransferFloat,
    ArchiveFloat,
    Ai,
    Keepalive,
    Media,
    Images,
    Text,
    Categories,
    Favorites,
    Resume,
    Playlist,
    Subtitles,
    Shares,
    Recent,
    Gallery,
    Layout,
    Saved,
    Expiry,
    Documents,
    Content,
    Duplicates,
}

impl Feature {
    pub const ALL: [Self; 24] = [
        Self::Share,
        Self::Clipboard,
        Self::Archive,
        Self::TransferFloat,
        Self::ArchiveFloat,
        Self::Ai,
        Self::Keepalive,
        Self::Media,
        Self::Images,
        Self::Text,
        Self::Categories,
        Self::Favorites,
        Self::Resume,
        Self::Playlist,
        Self::Subtitles,
        Self::Shares,
        Self::Recent,
        Self::Gallery,
        Self::Layout,
        Self::Saved,
        Self::Expiry,
        Self::Documents,
        Self::Content,
        Self::Duplicates,
    ];

    pub fn key(self) -> &'static str {
        match self {
            Self::Share => "shareLinksEnabled",
            Self::Clipboard => "clipboardShareDetect",
            Self::Archive => "cloudArchiveEnabled",
            Self::TransferFloat => "floatingTransferBall",
            Self::ArchiveFloat => "floatingUnarchiveWindow",
            Self::Ai => "aiBetaEnabled",
            Self::Keepalive => "sessionKeepalive",
            Self::Media => "mediaPlayback",
            Self::Images => "imagePreview",
            Self::Text => "textPreview",
            Self::Favorites => "favoriteFolders",
            Self::Resume => "resumePlayback",
            Self::Playlist => "continuousPlay",
            Self::Subtitles => "externalSubtitles",
            Self::Shares => "myShares",
            Self::Recent => "recentFiles",
            Self::Gallery => "imageGallery",
            Self::Layout => "folderLayout",
            Self::Saved => "recentSaved",
            Self::Expiry => "expiryNotice",
            Self::Documents => "documentPreview",
            Self::Content => "contentSearch",
            Self::Duplicates => "duplicateFinder",
            Self::Categories => "globalCategories",
        }
    }

    pub fn enabled(self, settings: &Value) -> bool {
        settings[self.key()] == true
            && match self {
                Self::Resume | Self::Playlist | Self::Subtitles => Self::Media.enabled(settings),
                Self::Gallery => Self::Images.enabled(settings),
                Self::Clipboard => Self::Share.enabled(settings),
                Self::ArchiveFloat => Self::Archive.enabled(settings),
                _ => true,
            }
    }
}

/// An existing document keeps the former Share/Archive defaults and every explicit choice.
pub(crate) fn legacy_defaults(settings: &mut Value) {
    settings["sessionKeepalive"] = json!(true);
    settings["globalCategories"] = json!(false);
    for f in &Feature::ALL[7..] {
        settings[f.key()] = json!(false);
    }
    settings["shareLinksEnabled"] = json!(true);
    settings["cloudArchiveEnabled"] = json!(true);
    settings["featurePreset"] = json!("custom");
    settings["featuresConfigured"] = json!(true);
    settings["featureRevision"] = json!(0);
}

pub(crate) fn fresh_settings() -> Value {
    let mut settings = preset("minimal").expect("built-in preset");
    settings["featuresConfigured"] = json!(false);
    settings
}

pub fn preset(mode: &str) -> Result<Value> {
    if !matches!(mode, "minimal" | "standard" | "advanced" | "custom") {
        return Err(Error::new("INVALID_ARG", "未知功能预设"));
    }
    let mut patch = json!({"featurePreset": mode, "featuresConfigured": true});
    if mode != "custom" {
        for feature in Feature::ALL {
            let enabled = match feature {
                Feature::Share
                | Feature::Archive
                | Feature::Media
                | Feature::Images
                | Feature::Categories
                | Feature::Favorites
                | Feature::Layout
                | Feature::Gallery
                | Feature::Documents
                | Feature::Expiry
                | Feature::Text => mode != "minimal",
                Feature::Keepalive => false,
                _ => mode == "advanced",
            };
            patch[feature.key()] = json!(enabled);
        }
    }
    Ok(patch)
}

pub(crate) fn merge(base: &mut Value, patch: &serde_json::Map<String, Value>) {
    let mut changed = false;
    for feature in Feature::ALL {
        if let Some(enabled) = patch.get(feature.key()).and_then(Value::as_bool) {
            changed |= base[feature.key()] != enabled;
            base[feature.key()] = json!(enabled);
        }
    }
    if changed {
        base["featurePreset"] = json!("custom");
    }
    if let Some(preset @ ("minimal" | "standard" | "advanced" | "custom")) =
        patch.get("featurePreset").and_then(Value::as_str)
    {
        base["featurePreset"] = json!(preset);
    }
    if let Some(configured) = patch.get("featuresConfigured").and_then(Value::as_bool) {
        base["featuresConfigured"] = json!(configured);
    }
    if let Some(revision) = patch.get("featureRevision").and_then(Value::as_u64) {
        base["featureRevision"] = json!(revision);
    }
}

pub fn disabled() -> Error {
    Error::new(
        "FEATURE_DISABLED",
        "此功能已关闭，可在侧栏「功能管理」中开启",
    )
}

/// Used only by active features. Revocation cancels in-flight futures and drains their leases.
pub struct Activity {
    stopped: watch::Sender<bool>,
    leases: RwLock<()>,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            stopped: watch::channel(false).0,
            leases: RwLock::new(()),
        }
    }
}

pub struct Lease<'a> {
    stopped: watch::Receiver<bool>,
    _guard: RwLockReadGuard<'a, ()>,
}

impl Activity {
    pub fn lease(&self) -> Result<Lease<'_>> {
        let stopped = self.stopped.subscribe();
        let guard = self.leases.try_read().map_err(|_| disabled())?;
        if *stopped.borrow() {
            return Err(disabled());
        }
        Ok(Lease {
            stopped,
            _guard: guard,
        })
    }

    pub fn cancel(&self) {
        self.stopped.send_replace(true);
    }

    pub async fn drain(&self) {
        let _guard = self.leases.write().await;
    }

    pub async fn run<T>(&self, task: impl Future<Output = Result<T>>) -> Result<T> {
        self.lease()?.run(task).await
    }
}

impl Lease<'_> {
    pub async fn run<T>(mut self, task: impl Future<Output = Result<T>>) -> Result<T> {
        tokio::select! {
            biased;
            _ = self.stopped.wait_for(|stopped| *stopped) => Err(disabled()),
            result = task => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{store::LocalStore, Core};

    #[tokio::test]
    async fn feature_disable_waits_for_the_active_request_to_drop() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path()).unwrap();
        core.set_settings(preset("standard").unwrap()).unwrap();
        let (entered, started) = tokio::sync::oneshot::channel();
        let requester = core.clone();
        let pending = tokio::spawn(async move {
            requester
                .run_feature(Feature::Archive, async {
                    entered.send(()).unwrap();
                    std::future::pending::<Result<()>>().await
                })
                .await
        });
        started.await.unwrap();
        core.apply_feature_settings(preset("minimal").unwrap())
            .await
            .unwrap();
        assert_eq!(pending.await.unwrap().unwrap_err().code, "FEATURE_DISABLED");
        core.apply_feature_settings(preset("standard").unwrap())
            .await
            .unwrap();
        assert_eq!(
            core.run_feature(Feature::Archive, async { Ok(42) })
                .await
                .unwrap(),
            42
        );
    }

    #[test]
    fn legacy_document_keeps_core_settings_and_explicit_feature_choices() {
        let dir = tempfile::tempdir().unwrap();
        let (store, _) = LocalStore::open(dir.path()).unwrap();
        store
            .write(&json!({"settings":{
                "aiBetaEnabled":true, "clipboardShareDetect":false, "floatingTransferBall":true,
                "serverOptIn":true, "downloadConcurrency":7, "theme":"dark"
            }}))
            .unwrap();
        let core = Core::open(dir.path()).unwrap();
        let current = core.settings();
        assert_eq!(current["featurePreset"], "custom");
        assert_eq!(current["featuresConfigured"], true);
        assert_eq!(current["downloadConcurrency"], 7);
        assert_eq!(current["theme"], "dark");
        assert_eq!(current["serverOptIn"], true);
        assert!(Feature::Share.enabled(&current));
        assert!(Feature::Archive.enabled(&current));
        assert!(Feature::Ai.enabled(&current));
        assert!(Feature::TransferFloat.enabled(&current));
        assert!(!Feature::Clipboard.enabled(&current));
    }
}
