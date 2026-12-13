use std::{path::PathBuf, time::Duration};

use serde_json::{json, Map, Value};

use crate::{hub::HubClient, Result};

#[derive(Clone, Copy)]
pub enum Surface {
    Desktop,
    Web,
}

impl Surface {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Web => "web",
        }
    }
}

pub fn install_panic_breadcrumb(profile: PathBuf) {
    let previous_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
            .unwrap_or_else(|| "unknown".into());
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
            .unwrap_or("non-string panic payload");
        crate::hub::record_panic_breadcrumb(&profile, &location, message);
        previous_hook(info);
    }));
}

pub fn record_rpc(
    hub: &HubClient,
    method: &str,
    background: bool,
    elapsed: Duration,
    result: &Result<Value>,
) {
    if method.starts_with("dialog.")
        || method == "clipboard.readText"
        || matches!(
            method,
            "hub.recordEvent" | "hub.sendTelemetry" | "hub.flushTelemetry"
        )
    {
        return;
    }
    let duration = elapsed.as_millis() as u64;
    let mut meta = json!({"method": method, "background": background});
    match result {
        Err(error)
            if !matches!(
                error.code.as_str(),
                "ABORTED" | "OPT_IN_REQUIRED" | "TELEMETRY_OPT_IN_REQUIRED" | "WEB_ACCESS"
            ) =>
        {
            if let Some(kind) = &error.io_kind {
                meta["ioKind"] = json!(kind);
            }
            if let Some(errno) = error.os_errno {
                meta["osErrno"] = json!(errno);
            }
            let level = rpc_error_level(method, background, error);
            hub.record_event_rich(
                level,
                method.split('.').next().unwrap_or("ipc"),
                Some(&error.code),
                &format!("{method} failed ({})", error.code),
                error.http_status,
                error.biz_code,
                Some(duration),
                Some(meta),
            );
        }
        Ok(_)
            if duration >= slow_call_threshold_ms(background)
                && !matches!(
                    method,
                    "auth.login"
                        | "hub.downloadUpdate"
                        | "hub.installUpdate"
                        | "chat.send"
                        | "fs.taskStatus"
                        | "archive.unarchive"
                ) =>
        {
            hub.record_event_rich(
                "warn",
                "slow_api",
                Some("SLOW_CALL"),
                &format!("{method} slow ({duration}ms)"),
                None,
                None,
                Some(duration),
                Some(meta),
            );
        }
        _ => {}
    }
}

fn slow_call_threshold_ms(background: bool) -> u64 {
    if background { 8000 } else { 3000 }
}

fn rpc_error_level(method: &str, background: bool, error: &crate::Error) -> &'static str {
    if (method == "auth.login" && error.code == "TIMEOUT")
        || (method == "auth.keepalive"
            && matches!(error.code.as_str(), "TIMEOUT" | "NETWORK" | "SERVER"))
        || (method.starts_with("coupon.") && error.code == "COUPON_UNQUALIFIED")
        || (method == "app.scheduleProfileMove" && error.code == "PROFILE_LOCATION")
        || (method.starts_with("share.")
            && matches!(
                error.code.as_str(),
                "SHARE_NEED_PASSCODE"
                    | "SHARE_BAD_PASSCODE"
                    | "SHARE_NOT_FOUND"
                    | "SHARE_ILLEGAL"
                    | "SHARE_EXPIRED"
                    | "SHARE_AUDITING"
                    | "SHARE_READER_LIMIT"
                    | "SHARE_FORBIDDEN"
                    | "SHARE_DIRECT_FORBIDDEN"
            ))
        || (background
            && ((matches!(
                error.code.as_str(),
                "TIMEOUT" | "HTTP" | "NETWORK"
            ) && matches!(method, "hub.checkUpdate" | "hub.listFeedback"))
                || (error.code == "TIMEOUT"
                    && matches!(
                        method,
                        "auth.quota" | "auth.getUserInfo" | "fs.dirDetail"
                    ))))
        || (background
            && method == "fs.dirDetail"
            && error.code == "SERVER"
            && error.http_status == Some(500))
    {
        "warn"
    } else {
        "error"
    }
}

pub fn record_renderer_event(hub: &HubClient, params: &Value) {
    hub.record_event_rich(
        params["level"].as_str().unwrap_or("info"),
        params["category"].as_str().unwrap_or("ui"),
        params["code"].as_str(),
        params["msg"].as_str().unwrap_or(""),
        params["httpStatus"]
            .as_u64()
            .and_then(|n| u16::try_from(n).ok()),
        params["bizCode"].as_i64(),
        params["durationMs"].as_u64(),
        params.get("meta").cloned(),
    );
}

pub fn cloud_category(category: &str) -> &'static str {
    match category {
        "lifecycle" => "lifecycle",
        "crash" => "crash",
        "transfer" => "transfer",
        "hub" => "hub",
        "ui" | "ui_perf" | "window" => "ui",
        "startup" => "startup",
        "performance" | "perf" => "performance",
        "slow_api" => "slow_api",
        "auth" => "auth",
        "fs" => "fs",
        "backup" => "backup",
        "archive" => "archive",
        "recycle" => "recycle",
        "share" => "share",
        "clipboard" => "ui",
        "agent" => "agent",
        "chat" => "chat",
        "dialog" => "dialog",
        "settings" => "settings",
        "account" => "account",
        "ipc" => "ipc",
        "network" | "hub_net" => "network",
        "runtime" | "hot_ui" | "app" => "runtime",
        _ => "app",
    }
}

pub fn cloud_meta(meta: &Value) -> Option<Value> {
    let mut safe = Map::new();
    for (key, value) in meta.as_object()? {
        let keep = match key.as_str() {
            "osErrno" => value
                .as_i64()
                .is_some_and(|v| (-1_000_000..=1_000_000).contains(&v)),
            "thresholdMs" | "count" | "elapsedMs" | "blockingMs" | "delayMs" | "bootMs"
            | "navigationToBootMs" | "uiInitMs" | "settingsMs" | "authStatusMs" | "firstListMs"
            | "firstUsableMs" | "nativeInitMs" | "profileMs" | "coreMs" | "queueOpenMs"
            | "hubInitMs" | "agentInitMs" | "items" | "directories" | "failedDirectories"
            | "queuedMs" | "persistMs" | "queueDepth" | "acceptedCount" => {
                value.as_u64().is_some_and(|v| v <= 86_400_000)
            }
            "loggedIn" | "background" | "settingsReady" | "firstListOk" => value.is_boolean(),
            "method" => value.as_str().is_some_and(known_method),
            "phase" => matches!(
                value.as_str(),
                Some(
                    "notice_click"
                        | "settings_open"
                        | "check"
                        | "verified"
                        | "install_started"
                        | "installer_opened"
                        | "restart_ready"
                        | "rollback"
                        | "failed"
                        | "abandoned"
                        | "scan"
                        | "queue_commit"
                )
            ),
            "view" => matches!(
                value.as_str(),
                Some("files" | "transfers" | "settings" | "recycle" | "chat" | "feedback")
            ),
            "surface" => matches!(value.as_str(), Some("desktop" | "web")),
            "crashArea" => matches!(
                value.as_str(),
                Some("desktop" | "core" | "transfer" | "web" | "dependency" | "other")
            ),
            "crashVersion" => value.as_str().is_some_and(|version| {
                let is_number = |part: &str| {
                    (1..=4).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())
                };
                let (base, beta) = version
                    .split_once("-beta.")
                    .map_or((version, None), |(base, index)| (base, Some(index)));
                base.split('.').count() == 3
                    && base.split('.').all(is_number)
                    && beta.is_none_or(is_number)
            }),
            "netKind" => matches!(
                value.as_str(),
                Some("timeout" | "connect_failed" | "body_error" | "decode_error" | "request_error" | "network_other")
            ),
            "ioKind" => matches!(
                value.as_str(),
                Some(
                    "NotFound"
                        | "PermissionDenied"
                        | "InvalidInput"
                        | "InvalidData"
                        | "AlreadyExists"
                        | "StorageFull"
                        | "ReadOnlyFilesystem"
                        | "InvalidFilename"
                        | "CrossesDevices"
                        | "ResourceBusy"
                        | "Interrupted"
                        | "UnexpectedEof"
                        | "Other"
                )
            ),
            _ => false,
        };
        if keep {
            safe.insert(key.clone(), value.clone());
        }
    }
    (!safe.is_empty()).then_some(Value::Object(safe))
}

fn known_method(value: &str) -> bool {
    matches!(
        value,
        "app.info"
            | "app.profileInfo"
            | "app.scheduleProfileMove"
            | "app.quit"
            | "app.openView"
            | "auth.status"
            | "auth.verify"
            | "auth.login"
            | "auth.logout"
            | "auth.quota"
            | "auth.getUserInfo"
            | "auth.qrStart"
            | "auth.qrPoll"
            | "auth.keepalive"
            | "coupon.check"
            | "coupon.consume"
            | "fs.list"
            | "fs.search"
            | "fs.info"
            | "fs.crumbs"
            | "fs.dirDetail"
            | "fs.storageDetail"
            | "fs.mkdir"
            | "fs.rename"
            | "fs.move"
            | "fs.copy"
            | "fs.remove"
            | "fs.revisions"
            | "fs.revertRevision"
            | "fs.taskStatus"
            | "archive.preview"
            | "archive.unarchive"
            | "archive.rightTimes"
            | "archive.queryTask"
            | "archive.targetDir"
            | "recycle.list"
            | "recycle.recover"
            | "recycle.remove"
            | "share.parse"
            | "share.token"
            | "share.detail"
            | "share.save"
            | "clipboard.readText"
            | "settings.get"
            | "settings.set"
            | "transfer.list"
            | "transfer.sync"
            | "transfer.activity"
            | "transfer.upload"
            | "transfer.download"
            | "transfer.pause"
            | "transfer.resume"
            | "transfer.retry"
            | "transfer.cancel"
            | "transfer.clear"
            | "transfer.remove"
            | "transfer.pauseAll"
            | "transfer.resumeAll"
            | "transfer.retryFailed"
            | "transfer.openItem"
            | "hub.config"
            | "hub.checkUpdate"
            | "hub.downloadUpdate"
            | "hub.installUpdate"
            | "hub.uiReady"
            | "hub.setOptIn"
            | "hub.submitFeedback"
            | "hub.listFeedback"
            | "hub.replyFeedback"
            | "hub.openExternalUrl"
            | "hub.openReleasePage"
            | "hub.applyUiHotfix"
            | "hub.rollbackUi"
            | "hub.reloadUi"
            | "agent.status"
            | "agent.boot"
            | "agent.shutdown"
            | "agent.journal"
            | "agent.setScope"
            | "agent.rotateToken"
            | "agent.disable"
            | "agent.enable"
            | "agent.mcpConfig"
            | "chat.status"
            | "chat.history"
            | "chat.config"
            | "chat.saveConfig"
            | "chat.test"
            | "chat.models"
            | "chat.send"
            | "chat.clear"
            | "chat.clearConfig"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_diagnostics_keep_real_boot_phases_and_remove_free_text() {
        let meta = cloud_meta(&json!({
            "method": "fs.dirDetail", "background": true, "settingsMs": 120, "authStatusMs": 12,
            "firstListMs": 400, "loggedIn": false, "phase": "verified", "surface": "web",
            "location": "/Users/example/private.txt", "items": -1, "host": "private.example",
            "netKind": "connect_failed", "crashArea": "transfer", "crashVersion": "1.3.8-beta.12"
        }))
        .unwrap();
        assert_eq!(
            meta,
            json!({"method":"fs.dirDetail","background":true,"settingsMs":120,
            "authStatusMs":12,"firstListMs":400,"loggedIn":false,"phase":"verified","surface":"web",
            "netKind":"connect_failed","crashArea":"transfer","crashVersion":"1.3.8-beta.12"})
        );
        assert!(cloud_meta(
            &json!({"method":"fs.privateIdentifier","phase":"unknown","items":"123","netKind":"private.example",
                "crashArea":"/private/engine","crashVersion":"1.3.8-hidden"})
        )
        .is_none());
        assert_eq!(cloud_category("perf"), "performance");
    }

    #[test]
    fn background_dir_detail_500_downgrades_to_warn() {
        let mut srv_500 = crate::Error::new("SERVER", "500");
        srv_500.http_status = Some(500);
        assert_eq!(rpc_error_level("fs.dirDetail", true, &srv_500), "warn");
        assert_eq!(rpc_error_level("fs.dirDetail", false, &srv_500), "error");
        assert_eq!(rpc_error_level("fs.list", true, &srv_500), "error");
        let auth_timeout = crate::Error::new("TIMEOUT", "timeout");
        assert_eq!(rpc_error_level("auth.login", true, &auth_timeout), "warn");
        for method in [
            "auth.quota",
            "auth.getUserInfo",
            "fs.dirDetail",
            "hub.checkUpdate",
            "hub.listFeedback",
        ] {
            assert_eq!(rpc_error_level(method, true, &auth_timeout), "warn", "{method}");
            assert_eq!(rpc_error_level(method, false, &auth_timeout), "error", "{method}");
        }
        let hub_http = crate::Error::new("HTTP", "502");
        let hub_net = crate::Error::new("NETWORK", "eof");
        for method in ["hub.checkUpdate", "hub.listFeedback"] {
            assert_eq!(rpc_error_level(method, true, &hub_http), "warn", "{method}");
            assert_eq!(rpc_error_level(method, true, &hub_net), "warn", "{method}");
            assert_eq!(rpc_error_level(method, false, &hub_http), "error", "{method}");
        }
        assert_eq!(rpc_error_level("fs.list", true, &auth_timeout), "error");
        let loc_err = crate::Error::new("PROFILE_LOCATION", "bad dir");
        assert_eq!(rpc_error_level("app.scheduleProfileMove", false, &loc_err), "warn");
        let share_pwd = crate::Error::new("SHARE_NEED_PASSCODE", "need pwd");
        assert_eq!(rpc_error_level("share.token", false, &share_pwd), "warn");
        assert_eq!(slow_call_threshold_ms(false), 3000);
        assert_eq!(slow_call_threshold_ms(true), 8000);
    }
}
