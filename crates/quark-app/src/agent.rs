use quark_agent::{
    chat::EventCallback, host::ToolHost, policy::AgentToolError, runtime::AgentRuntime,
};
use quark_core::{
    features::{self, Activity, Feature},
    Core, Error, Result,
};
use quark_transfer::TransferManager;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::Mutex;

struct ActiveAgent {
    runtime: Arc<AgentRuntime>,
    activity: Activity,
}

impl ActiveAgent {
    async fn stop(&self) {
        self.activity.cancel();
        self.activity.drain().await;
        self.runtime.suspend_gateway().await;
    }
}

/// The disabled slot owns no tool registry, chat client, journal, socket or task.
pub struct AgentModule {
    core: Core,
    transfers: TransferManager,
    active: Mutex<Option<Arc<ActiveAgent>>>,
    exiting: AtomicBool,
}

impl AgentModule {
    pub fn new(core: Core, transfers: TransferManager) -> Arc<Self> {
        Arc::new(Self {
            core,
            transfers,
            active: Mutex::new(None),
            exiting: AtomicBool::new(false),
        })
    }

    async fn start(&self, require_gateway: bool) -> Result<Arc<ActiveAgent>> {
        let core = self.core.clone();
        let runtime = AgentRuntime::new(
            self.core.profile_dir(),
            ToolHost::new(self.core.clone(), self.transfers.clone()),
            Arc::new(move || core.session_generation()),
        )
        .map_err(agent_error)?;
        if let Err(error) = runtime.resume_gateway().await {
            runtime.suspend_gateway().await;
            if require_gateway {
                return Err(agent_error(error));
            }
            eprintln!("[agent] 网关恢复失败：{}", error.message);
        }
        Ok(Arc::new(ActiveAgent {
            runtime,
            activity: Activity::default(),
        }))
    }

    /// Restore a previously configured external gateway; the chat client stays lazy.
    pub async fn restore(&self) -> Result<()> {
        let mut active = self.active.lock().await;
        if !self.exiting.load(Ordering::Acquire)
            && active.is_none()
            && self.core.feature_enabled(Feature::Ai)
            && self.core.profile_dir().join("agent/access.bin").is_file()
        {
            *active = Some(self.start(false).await?);
        }
        Ok(())
    }

    pub(crate) async fn apply_settings(&self, patch: Value) -> Result<Value> {
        let mut active = self.active.lock().await;
        if self.exiting.load(Ordering::Acquire) {
            return Err(Error::new("ABORTED", "客户端正在退出"));
        }
        let enabling = patch[Feature::Ai.key()] == true
            && active.is_none()
            && self.core.profile_dir().join("agent/access.bin").is_file();
        // Never accept a connection until persistence succeeds. Pure chat stays lazy.
        let previous = enabling.then(|| self.core.settings());
        let saved = self.core.apply_feature_settings(patch.clone()).await?;
        if enabling {
            match self.start(true).await {
                Ok(service) => *active = Some(service),
                Err(error) => {
                    let mut rollback = previous.expect("snapshot before gateway restore");
                    rollback.as_object_mut().unwrap().retain(|key, _| {
                        patch.get(key).is_some()
                            || key == "featurePreset"
                            || key == "featuresConfigured"
                    });
                    self.core.apply_feature_settings(rollback).await?;
                    return Err(error);
                }
            }
        } else if !Feature::Ai.enabled(&saved) {
            if let Some(service) = active.take() {
                service.stop().await;
            }
        }
        Ok(saved)
    }

    pub async fn call(
        &self,
        method: &str,
        params: Value,
        events: Option<EventCallback>,
    ) -> Result<Value> {
        let service = {
            let mut active = self.active.lock().await;
            if self.exiting.load(Ordering::Acquire) || !self.core.feature_enabled(Feature::Ai) {
                return Err(features::disabled());
            }
            if active.is_none() {
                *active = Some(self.start(false).await?);
            }
            active.as_ref().expect("active agent").clone()
        };
        if matches!(method, "agent.enable" | "agent.disable" | "agent.rotate") {
            let method = method.to_owned();
            return tokio::spawn(async move {
                // Once accepted, gateway mutations drain before module teardown.
                let _lease = service.activity.lease()?;
                service
                    .runtime
                    .handle(&method, params, events)
                    .await
                    .map_err(agent_error)
            })
            .await
            .map_err(|_| Error::new("INTERNAL", "Agent 切换意外中断"))?;
        }
        service
            .activity
            .run(async {
                service
                    .runtime
                    .handle(method, params, events)
                    .await
                    .map_err(agent_error)
            })
            .await
    }

    pub async fn reset_for_account_change(&self) {
        if let Some(service) = self.active.lock().await.as_ref() {
            service.runtime.reset_for_account_change();
        }
    }

    pub async fn stop(&self) {
        self.exiting.store(true, Ordering::Release);
        let mut active = self.active.lock().await;
        if let Some(service) = active.take() {
            service.stop().await;
        }
    }
}

fn agent_error(error: AgentToolError) -> Error {
    let mut message = error.message;
    if let Some(hint) = error.hint {
        message.push_str(&format!("（提示：{hint}）"));
    }
    if let Some(upstream) = error.upstream_message {
        message.push_str(&format!("（上游：{upstream}）"));
    }
    Error::new(
        error
            .raw_code
            .unwrap_or_else(|| error.code.as_str().to_owned()),
        message,
    )
}
