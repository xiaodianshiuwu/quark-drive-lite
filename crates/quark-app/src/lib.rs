//! Application services shared by the desktop and standalone Web hosts.
pub mod agent;
pub mod settings;

use quark_core::{features::Feature, Core, Result};
use quark_transfer::TransferManager;
use serde_json::Value;

pub fn scheduler_settings_changed(before: &Value, after: &Value) -> bool {
    ["uploadConcurrency", "downloadConcurrency"]
        .iter()
        .any(|key| before[*key] != after[*key])
}

/// Apply feature policy at task admission. Existing queue entries belong to the transfer engine.
pub async fn transfer_call(
    core: &Core,
    transfers: &TransferManager,
    method: &str,
    params: Value,
) -> Result<Value> {
    if method == "transfer.download" && params.get("share").is_some_and(Value::is_object) {
        // The queue operation is durable and must complete once admitted.
        if !core.feature_enabled(Feature::Share) {
            return Err(quark_core::features::disabled());
        }
    }
    transfers.call(method, params).await
}
