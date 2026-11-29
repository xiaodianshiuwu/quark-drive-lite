//! Public AGPL-3.0-only transfer engine adapter stub.
//!
//! This module defines the exact internal boundary between the public AGPL-3.0-only
//! `TransferManager` queue/persistence/IPC layer and a transfer execution engine.
//!
//! Notice: The project's in-house proprietary high-speed download/upload engines are not
//! included in the public repository. Community developers may either:
//! - Implement custom transfer logic directly behind these functions under AGPL-3.0-only;
//! - Use the official prebuilt release binaries; or
//! - Contact the author to request individually authorized access to the proprietary engine source.

use crate::manager::{err, Result, RunTelemetry, Task, TransferManager};
use quark_core::Core;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub(crate) const ENGINE_KIND: &str = "public-stub";

pub(crate) struct EngineState;

impl EngineState {
    pub(crate) fn new(_core: &Core) -> Result<Self> {
        Ok(Self)
    }
}

pub(crate) async fn run_download(
    _manager: &TransferManager,
    _id: &str,
    _token: &CancellationToken,
    _tel: &Arc<RunTelemetry>,
) -> Result<()> {
    Err(err(
        "ENGINE_UNAVAILABLE",
        "当前公开源码构建使用 AGPL 公开适配空桩，不含专有高速下载引擎。请使用官方正式发行版、自行接入传输实现，或联系项目作者申请引擎源码。",
    ))
}

pub(crate) async fn run_upload(
    _manager: &TransferManager,
    _id: &str,
    _token: &CancellationToken,
    _tel: &Arc<RunTelemetry>,
) -> Result<()> {
    Err(err(
        "ENGINE_UNAVAILABLE",
        "当前公开源码构建使用 AGPL 公开适配空桩，不含专有高速上传引擎。请使用官方正式发行版、自行接入传输实现，或联系项目作者申请引擎源码。",
    ))
}

pub(crate) async fn cleanup_download(task: &Task) -> Result<()> {
    if let Some(temp) = task.checkpoint["tempPath"].as_str() {
        let _ = tokio::fs::remove_file(temp).await;
    }
    if let Some(meta) = task.checkpoint["metaPath"].as_str() {
        let _ = tokio::fs::remove_file(meta).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_stub_identifies_engine_kind() {
        assert_eq!(ENGINE_KIND, "public-stub");
    }
}
