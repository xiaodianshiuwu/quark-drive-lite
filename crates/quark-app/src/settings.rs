//! Serialize feature transitions for both application hosts.
use crate::agent::AgentModule;
use quark_core::{
    diagnostics::Surface,
    features::{self, Feature},
    Core, Error, Result,
};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::Mutex;

pub struct FeatureSettings {
    core: Core,
    agent: Arc<AgentModule>,
    surface: Surface,
    transition: Mutex<()>,
    keepalive: Mutex<Option<tokio::task::JoinHandle<()>>>,
    exiting: std::sync::atomic::AtomicBool,
}

impl FeatureSettings {
    pub fn new(core: Core, agent: Arc<AgentModule>, surface: Surface) -> Arc<Self> {
        Arc::new(Self {
            core,
            agent,
            surface,
            transition: Mutex::new(()),
            keepalive: Mutex::new(None),
            exiting: false.into(),
        })
    }

    async fn sync_keepalive(&self) {
        let mut slot = self.keepalive.lock().await;
        if self.core.feature_enabled(Feature::Keepalive)
            && !self.exiting.load(std::sync::atomic::Ordering::Acquire)
        {
            if slot.is_none() {
                let core = self.core.clone();
                *slot = Some(tokio::spawn(async move {
                    let scheduler = quark_core::KeepaliveScheduler::new();
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                        scheduler.tick(&core).await;
                    }
                }));
            }
        } else if let Some(task) = slot.take() {
            task.abort();
            let _ = task.await;
        }
    }
    pub async fn restore(&self) {
        self.sync_keepalive().await;
    }
    pub async fn shutdown(&self) {
        self.exiting
            .store(true, std::sync::atomic::Ordering::Release);
        let _guard = self.transition.lock().await;
        self.sync_keepalive().await;
    }
    pub async fn apply(self: &Arc<Self>, method: &str, mut patch: Value) -> Result<Value> {
        if method == "features.applyPreset" {
            patch = features::preset(patch["mode"].as_str().unwrap_or_default())?;
            if matches!(self.surface, Surface::Web) {
                let fields = patch.as_object_mut().expect("preset object");
                for feature in [Feature::TransferFloat, Feature::ArchiveFloat] {
                    fields.remove(feature.key());
                }
            }
        }
        if method == "settings.set" {
            if let Some(fields) = patch.as_object_mut() {
                fields.remove("featureRevision");
                fields.remove("featurePreset");
                if matches!(self.surface, Surface::Web) {
                    fields.remove(Feature::TransferFloat.key());
                    fields.remove(Feature::ArchiveFloat.key());
                }
            }
        }
        if patch.get("serverOptIn").is_some() || patch.get("telemetryOptIn").is_some() {
            return Err(Error::new("INVALID_ARG", "请使用「作者服务器连接」设置"));
        }
        if !Feature::ALL
            .iter()
            .any(|feature| patch.get(feature.key()).is_some())
        {
            return self.core.set_settings(patch);
        }
        let settings = self.clone();
        // Complete a transition even if the IPC caller disconnects while it drains tasks.
        tokio::spawn(async move {
            let _transition = settings.transition.lock().await;
            if settings.exiting.load(std::sync::atomic::Ordering::Acquire) {
                return Err(Error::new("ABORTED", "客户端正在退出"));
            }
            let result = if patch.get(Feature::Ai.key()).is_some() {
                settings.agent.apply_settings(patch).await
            } else {
                settings.core.apply_feature_settings(patch).await
            };
            settings.sync_keepalive().await;
            result
        })
        .await
        .map_err(|_| Error::new("INTERNAL", "功能切换意外中断"))?
    }
}
