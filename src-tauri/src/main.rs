#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use quark_app::{agent::AgentModule, settings::FeatureSettings};
use quark_core::{
    hub::{HubClient, HubConfig},
    Core, Error, Result,
};
use quark_transfer::TransferManager;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{Emitter, Manager};

mod desktop_locale;
mod profile_location;
mod update_receipt;
use desktop_locale::text as native_text;

#[cfg(target_os = "linux")]
mod linux_desktop;

#[derive(Clone)]
struct State {
    core: Core,
    transfers: TransferManager,
    /// Agent 子系统（工具层 + 网关 + 内置对话）。
    agent: Arc<AgentModule>,
    features: Arc<FeatureSettings>,
    /// 可选作者服务器客户端（默认关闭，未开启时零外传）。
    hub: HubClient,
    /// L2 前端签名热更新状态与看门狗确认标记。
    hot_ui_confirmed: Arc<AtomicBool>,
    hot_ui_active: Arc<AtomicBool>,
    hot_ui_generation: Arc<AtomicU64>,
    shutting_down: Arc<AtomicBool>,
    login: Arc<WebLogin>,
    logging_out: Arc<AtomicBool>,
    account_control: Arc<tokio::sync::Mutex<()>>,
    last_unarchive: Arc<std::sync::Mutex<Option<(u64, Value)>>>,
    profile_location: Arc<profile_location::ProfileLocation>,
    managed_update_package: Arc<tokio::sync::Mutex<Option<tempfile::TempDir>>>,
    #[cfg(target_os = "linux")]
    linux_runtime: Value,
    _profile_lock: Arc<std::fs::File>,
}

const HOT_UI_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' qdl-media: http://qdl-media.localhost https://qdl-media.localhost data:; media-src 'self' blob: qdl-media: http://qdl-media.localhost https://qdl-media.localhost; connect-src ipc: http://ipc.localhost https://ipc.localhost; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";

fn hot_ui_entry_url() -> tauri::Url {
    #[cfg(target_os = "windows")]
    let raw = "http://qdl-ui.localhost/index.html";
    #[cfg(not(target_os = "windows"))]
    let raw = "qdl-ui://localhost/index.html";
    tauri::Url::parse(raw).expect("valid hot-ui url")
}

fn builtin_ui_entry_url() -> tauri::Url {
    #[cfg(target_os = "windows")]
    let raw = "http://tauri.localhost/index.html";
    #[cfg(not(target_os = "windows"))]
    let raw = "tauri://localhost/index.html";
    tauri::Url::parse(raw).expect("valid builtin url")
}

fn ui_url_for_page(page: &str, hot_active: bool) -> tauri::WebviewUrl {
    if hot_active {
        #[cfg(target_os = "windows")]
        let raw = format!("http://qdl-ui.localhost/{page}");
        #[cfg(not(target_os = "windows"))]
        let raw = format!("qdl-ui://localhost/{page}");
        tauri::WebviewUrl::External(tauri::Url::parse(&raw).expect("valid hot-ui page url"))
    } else {
        tauri::WebviewUrl::App(page.into())
    }
}

fn floating_page_for_label(label: &str) -> Option<&'static str> {
    match label {
        "float-ball" => Some("float-ball.html"),
        "float-unarchive" => Some("float-unarchive.html"),
        _ => None,
    }
}

fn floating_uses_hot_ui(app: &tauri::AppHandle, page: &str, hot_active: bool) -> bool {
    hot_active
        && app
            .try_state::<State>()
            .is_some_and(|st| quark_core::hot_ui::read_verified_asset(&st.core.profile_dir(), page).is_some())
}

fn sync_floating_windows_ui_origin(app: &tauri::AppHandle, hot_active: bool) {
    for label in ["float-ball", "float-unarchive"] {
        let Some(page) = floating_page_for_label(label) else {
            continue;
        };
        let Some(win) = app.get_webview_window(label) else {
            continue;
        };
        let use_hot = floating_uses_hot_ui(app, page, hot_active);
        let url_str = if use_hot {
            #[cfg(target_os = "windows")]
            { format!("http://qdl-ui.localhost/{page}") }
            #[cfg(not(target_os = "windows"))]
            { format!("qdl-ui://localhost/{page}") }
        } else {
            #[cfg(target_os = "windows")]
            { format!("http://tauri.localhost/{page}") }
            #[cfg(not(target_os = "windows"))]
            { format!("tauri://localhost/{page}") }
        };
        if let Ok(url) = tauri::Url::parse(&url_str) {
            let _ = win.navigate(url);
        }
    }
}

fn arm_hot_ui_watchdog(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    profile: PathBuf,
    confirmed: Arc<AtomicBool>,
    active: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    hub: HubClient,
) {
    let expected_gen = generation.fetch_add(1, Ordering::SeqCst) + 1;
    confirmed.store(false, Ordering::SeqCst);
    active.store(true, Ordering::SeqCst);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(8)).await;
        if generation.load(Ordering::SeqCst) == expected_gen
            && active.load(Ordering::SeqCst)
            && !confirmed.load(Ordering::SeqCst)
        {
            quark_core::hot_ui::rollback(&profile, env!("CARGO_PKG_VERSION"), true);
            active.store(false, Ordering::SeqCst);
            hub.record_event(
                "warn",
                "hot_ui",
                Some("HOT_UI_ROLLBACK"),
                "hot UI boot watchdog timed out; rolled back to built-in UI",
            );
            let _ = window.navigate(builtin_ui_entry_url());
            sync_floating_windows_ui_origin(&app, false);
        }
    });
}

fn shell_error(e: impl std::fmt::Display) -> Error {
    Error::new("SYSTEM", e.to_string())
}

fn file_action_error(action: &str, error: &std::io::Error) -> Error {
    use std::io::ErrorKind;
    let reason = match error.kind() {
        ErrorKind::NotFound => native_text("not_found"),
        ErrorKind::PermissionDenied => native_text("denied"),
        ErrorKind::AlreadyExists => native_text("exists"),
        ErrorKind::InvalidInput => native_text("invalid"),
        _ => native_text("other"),
    };
    let message = match error.raw_os_error() {
        Some(code) => format!("{action}: {reason} ({code})"),
        None => format!("{action}: {reason}"),
    };
    Error::new("SYSTEM", message)
}

fn is_local_origin(window: &tauri::WebviewWindow) -> bool {
    window.url().is_ok_and(|u| {
        u.scheme() == "tauri"
            || u.scheme() == "qdl-ui"
            || ((u.scheme() == "http" || u.scheme() == "https")
                && matches!(u.host_str(), Some("tauri.localhost" | "qdl-ui.localhost")))
    })
}

fn trusted(window: &tauri::WebviewWindow) -> bool {
    window.label() == "main" && is_local_origin(window)
}

fn trusted_floating(window: &tauri::WebviewWindow, method: &str) -> bool {
    matches!(window.label(), "float-ball" | "float-unarchive")
        && is_local_origin(window)
        && matches!(
            method,
            "app.openView"
                | "float.close"
                | "float.unarchiveState"
                | "settings.get"
                | "transfer.list"
                | "transfer.activity"
        )
}

fn sync_floating_window(app: &tauri::AppHandle, label: &str, enabled: bool) {
    if !enabled {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.close();
        }
        return;
    }
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.show();
        return;
    }
    let (page, title, width, height, setting_key) = match label {
        "float-ball" => ("float-ball.html", "传输悬浮球", 242.0, 62.0, "floatingTransferBall"),
        "float-unarchive" => (
            "float-unarchive.html",
            "云解压悬浮窗",
            328.0,
            172.0,
            "floatingUnarchiveWindow",
        ),
        _ => return,
    };
    let use_hot = app
        .try_state::<State>()
        .is_some_and(|st| floating_uses_hot_ui(app, page, st.hot_ui_active.load(Ordering::SeqCst)));
    if let Ok(win) = tauri::WebviewWindowBuilder::new(
        app,
        label,
        ui_url_for_page(page, use_hot),
    )
    .title(title)
    .inner_size(width, height)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .build()
    {
        let close_app = app.clone();
        win.on_window_event(move |event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if let Some(st) = close_app.try_state::<State>() {
                    if st.shutting_down.load(Ordering::SeqCst) {
                        return;
                    }
                    if st
                        .core
                        .settings()
                        .get(setting_key)
                        .and_then(|v| v.as_bool())
                        == Some(true)
                    {
                        let _ = st.core.set_settings(json!({ setting_key: false }));
                        let _ = close_app.emit_to("main", "qk:settings-sync", st.core.settings());
                    }
                }
            }
        });
    }
}

#[tauri::command]
async fn preview_bytes(window:tauri::WebviewWindow,state:tauri::State<'_,State>,id:String) -> Result<tauri::ipc::Response> {
    if !trusted(&window) { return Err(Error::new("FORBIDDEN","仅限主窗口使用")); }
    let part=state.core.preview_part(&id,None,false).await;
    if part.status!=200 { return Err(Error::new("PREVIEW","播放片段请求失败")); }
    Ok(tauri::ipc::Response::new(part.bytes))
}

#[tauri::command]
async fn qk_call(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, State>,
    method: String,
    params: Value,
) -> Result<Value> {
    if !trusted(&window) && !trusted_floating(&window, &method) {
        return Err(Error::new("FORBIDDEN", "只允许应用主界面调用"));
    }
    let started = std::time::Instant::now();
    let background = params["background"] == true;
    let result = qk_call_inner(&window, &app, &state, &method, params).await;
    quark_core::diagnostics::record_rpc(&state.hub, &method, background, started.elapsed(), &result);
    result
}

#[cfg(unix)]
fn read_clipboard_command(bin: &str, args: &[&str]) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut child = Command::new(bin)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + Duration::from_millis(500);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut buf = Vec::new();
                if let Some(stdout) = child.stdout.take() {
                    let _ = stdout.take(16 * 1024).read_to_end(&mut buf);
                }
                return Some(String::from_utf8_lossy(&buf).chars().take(4096).collect());
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn read_clipboard_text_native() -> String {
    read_clipboard_command("/usr/bin/pbpaste", &[]).unwrap_or_default()
}

#[cfg(target_os = "windows")]
fn read_clipboard_text_native() -> String {
    const CF_UNICODETEXT: u32 = 13;
    const MAX_WCHARS: usize = 8192;
    extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut std::ffi::c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> *mut std::ffi::c_void;
        fn GlobalLock(hmem: *mut std::ffi::c_void) -> *const u16;
        fn GlobalSize(hmem: *mut std::ffi::c_void) -> usize;
        fn GlobalUnlock(hmem: *mut std::ffi::c_void) -> i32;
    }
    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return String::new();
        }
        let _guard = ClipboardGuard;
        let handle = GetClipboardData(CF_UNICODETEXT);
        if handle.is_null() {
            return String::new();
        }
        let byte_size = GlobalSize(handle);
        let max_len = (byte_size / std::mem::size_of::<u16>()).min(MAX_WCHARS);
        if max_len == 0 {
            return String::new();
        }
        let ptr = GlobalLock(handle);
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while len < max_len && *ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        let text = String::from_utf16_lossy(slice).chars().take(4096).collect();
        GlobalUnlock(handle);
        text
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn read_clipboard_text_native() -> String {
    if std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty()) {
        if let Some(text) = read_clipboard_command("wl-paste", &["--no-newline", "--type", "text/plain"]) {
            return text;
        }
    }
    read_clipboard_command("xclip", &["-o", "-selection", "clipboard"])
        .or_else(|| read_clipboard_command("xsel", &["-ob"]))
        .unwrap_or_default()
}

async fn qk_call_inner(
    window: &tauri::WebviewWindow,
    app: &tauri::AppHandle,
    state: &tauri::State<'_, State>,
    method: &str,
    params: Value,
) -> Result<Value> {
    if method == "app.quit" {
        app.exit(0);
        return Ok(Value::Null);
    }
    if method == "clipboard.readText" {
        if !state.core.feature_enabled(quark_core::features::Feature::Clipboard) {
            return Err(quark_core::features::disabled());
        }
        let text = tokio::time::timeout(
            Duration::from_millis(600),
            tokio::task::spawn_blocking(read_clipboard_text_native),
        )
        .await
        .ok()
        .and_then(|res| res.ok())
        .unwrap_or_default();
        return Ok(json!({ "text": text }));
    }
    if method == "app.openView" {
        if let Some(main_win) = app.get_webview_window("main") {
            let _ = main_win.unminimize();
            let _ = main_win.show();
            let _ = main_win.set_focus();
        }
        let _ = app.emit_to("main", "qk:open-view", params);
        return Ok(json!({ "ok": true }));
    }
    if method == "float.close" {
        let target = params["target"].as_str().unwrap_or("");
        let (label, setting_key) = match target {
            "ball" => ("float-ball", "floatingTransferBall"),
            "unarchive" => ("float-unarchive", "floatingUnarchiveWindow"),
            _ => return Err(Error::new("INVALID_ARG", "未知悬浮窗标识")),
        };
        let _account_guard = state.account_control.lock().await;
        let _ = state.core.set_settings(json!({ setting_key: false }));
        if target == "unarchive" {
            reset_unarchive_progress(app, state);
        }
        sync_floating_window(app, label, false);
        let _ = app.emit_to("main", "qk:settings-sync", state.core.settings());
        return Ok(json!({ "ok": true }));
    }
    if matches!(method, "float.unarchiveSession" | "float.unarchiveProgress" | "float.unarchiveState") {
        let _account_guard = state.account_control.lock().await;
        if state.login.active()
            || state.logging_out.load(Ordering::SeqCst)
            || state.core.account_key().is_none()
        {
            return Ok(Value::Null);
        }
        let generation = state.core.session_generation();
        if method == "float.unarchiveSession" {
            return Ok(json!(generation));
        }
        if method == "float.unarchiveState" {
            let cached = state.last_unarchive.lock().ok();
            return Ok(cached
                .as_deref()
                .and_then(Option::as_ref)
                .filter(|(owner, _)| *owner == generation)
                .map_or(Value::Null, |(_, progress)| progress.clone()));
        }
        let progress = &params["progress"];
        let state_name = progress["state"].as_str();
        if params["generation"].as_u64() != Some(generation)
            || !matches!(state_name, Some("running" | "done" | "error"))
        {
            return Ok(Value::Null);
        }
        let enabled = state
            .core
            .settings()
            .get("floatingUnarchiveWindow")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if enabled {
            if let Ok(mut guard) = state.last_unarchive.lock() {
                *guard = (state_name == Some("running")).then(|| (generation, progress.clone()));
            }
            sync_floating_window(app, "float-unarchive", true);
            let _ = app.emit_to("float-unarchive", "qk:unarchive-progress", progress);
        }
        return Ok(json!({ "ok": true }));
    }
    if method == "app.info" {
        #[cfg(target_os = "linux")]
        let linux_runtime = &state.linux_runtime;
        #[cfg(not(target_os = "linux"))]
        let linux_runtime = &Value::Null;
        let profile = state.core.profile_dir();
        let update_status = take_update_status(&profile);
        if let Some(status) = update_status {
            update_receipt::clear(&profile);
            record_update_phase(&state.hub, if status == "restored" { "rollback" } else { "failed" }, None);
        }
        return Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "updateRestored": update_status == Some("restored"),
            "updateFailed": update_status == Some("failed"),
            "runtime": "Tauri 2 + Rust",
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "engineKind": state.transfers.engine_kind(),
            "linuxRuntime": linux_runtime,
        }));
    }
    if method == "app.profileInfo" {
        return Ok(state.profile_location.info());
    }
    if method == "app.scheduleProfileMove" {
        let target = match params.get("target") {
            Some(Value::Null) => None,
            Some(Value::String(path)) => Some(PathBuf::from(path)),
            _ => return Err(Error::new("INVALID_ARG", "请选择资料目录或取消迁移")),
        };
        let profile = state.profile_location.clone();
        return tauri::async_runtime::spawn_blocking(move || {
            profile.schedule(target.as_deref())?;
            Ok(profile.info())
        })
        .await
        .map_err(shell_error)?;
    }
    if method == "settings.set" && (params.get("telemetryOptIn").is_some() || params.get("serverOptIn").is_some()) {
        return Err(Error::new("INVALID_ARG", "请使用「作者服务器连接」设置"));
    }
    if method == "auth.qrStart" {
        // Reserve under the same lock as web login. Release it before network I/O.
        let guard = state.account_control.lock().await;
        if state.logging_out.load(Ordering::SeqCst) {
            return Err(Error::new("ABORTED", "正在退出登录"));
        }
        cancel_web_login(app, state);
        let request = state.core.qr_start();
        drop(guard);
        return request.await;
    }
    if method == "auth.login" {
        let res = login(app.clone(), state.inner().clone()).await;
        if res.is_ok() {
            state.transfers.notify_change();
        }
        return res;
    }
    if (state.login.active() || state.logging_out.load(Ordering::SeqCst))
        && matches!(
            method,
            "transfer.upload"
                | "transfer.download"
                | "transfer.resume"
                | "transfer.retry"
                | "transfer.resumeAll"
                | "transfer.retryFailed"
        )
    {
        return Err(Error::new("CONFLICT", "账号状态切换中，请稍后再启动传输"));
    }
    if method.starts_with("dialog.") {
        return dialog(app, window, method, params).await;
    }
    if method.starts_with("hub.") {
        let ver = env!("CARGO_PKG_VERSION");
        return match method {
            "hub.config" => Ok(state.hub.config_info(ver)),
            "hub.setOptIn" => {
                let opt_in = params["optIn"].as_bool().unwrap_or(false);
                state.hub.set_opt_in(opt_in, params["includeTelemetry"] == true, ver)
            }
            "hub.setTelemetryOptIn" => {
                let opt_in = params["optIn"].as_bool().ok_or_else(|| Error::new("INVALID_ARG", "请选择是否授权遥测"))?;
                state.hub.set_telemetry_opt_in(opt_in, ver)
            }
            "hub.checkUpdate" => {
                let started = std::time::Instant::now();
                let result = state.hub.check_update(ver).await;
                if result.is_ok() {
                    record_update_phase(&state.hub, "check", Some(started.elapsed()));
                }
                result
            }
            "hub.downloadUpdate" => {
                let asset_key = params["assetKey"].as_str();
                let mut managed_package = state.managed_update_package.lock().await;
                let cache = if params["managed"].as_bool() == Some(true) {
                    let mut builder = tempfile::Builder::new();
                    builder.prefix("qdl-package-");
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        builder.permissions(std::fs::Permissions::from_mode(0o700));
                    }
                    let dir = builder.tempdir_in(state.core.profile_dir()).map_err(shell_error)?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
                            .map_err(shell_error)?;
                    }
                    Some(dir)
                } else {
                    None
                };
                let local_dir = match &cache {
                    Some(dir) => Some(dir.path().to_str().ok_or_else(|| {
                        Error::new("INVALID_ARG", "更新暂存目录无法以 UTF-8 表示")
                    })?),
                    None => params["localDir"].as_str(),
                };
                let ev_handle = app.clone();
                let started = std::time::Instant::now();
                let result = state.hub.download_update(ver, asset_key, local_dir, move |prog| {
                    let _ = ev_handle.emit_to("main", "qk:update-progress", prog);
                }).await;
                if result.is_ok() {
                    *managed_package = cache;
                    record_update_phase(&state.hub, "verified", Some(started.elapsed()));
                }
                result
            }
            "hub.installUpdate" => {
                let requested_path = params["path"].as_str().filter(|path| !path.is_empty());
                let update = state.hub.verified_update_for_install(requested_path)?;
                let target = update.version().to_owned();
                let started = std::time::Instant::now();
                let silent = params["silent"] == true;
                let result = install_verified_update(state, update, silent).await;
                if let Ok(status) = &result {
                    let restarting = status["restarting"] == true;
                    let installer_opened = status["mode"] == "installer_opened";
                    if restarting || installer_opened {
                        if !target.is_empty() && target != ver {
                            let _ = update_receipt::write(&state.core.profile_dir(), ver, &target);
                        }
                        record_update_phase(&state.hub, if restarting { "install_started" } else { "installer_opened" },
                            Some(started.elapsed()));
                    }
                    if restarting {
                        exit_for_update(app);
                    }
                }
                result
            }
            "hub.openReleasePage" => {
                #[cfg(target_os = "linux")]
                open_with_clean_env(quark_core::hub::GITHUB_RELEASES_URL)
                    .map_err(|e| file_action_error(native_text("browser"), &e))?;
                #[cfg(not(target_os = "linux"))]
                open::that(quark_core::hub::GITHUB_RELEASES_URL)
                    .map_err(|e| file_action_error(native_text("browser"), &e))?;
                Ok(json!({ "ok": true, "url": quark_core::hub::GITHUB_RELEASES_URL }))
            }
            "hub.openExternalUrl" => {
                let raw = params["url"].as_str().unwrap_or("").trim();
                let parsed = tauri::Url::parse(raw)
                    .map_err(|_| Error::new("INVALID_ARG", "链接地址格式无效"))?;
                if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
                    return Err(Error::new("FORBIDDEN", "安全策略仅允许打开 HTTPS 外部链接"));
                }
                #[cfg(target_os = "linux")]
                open_with_clean_env(parsed.as_str())
                    .map_err(|e| file_action_error(native_text("browser"), &e))?;
                #[cfg(not(target_os = "linux"))]
                open::that(parsed.as_str())
                    .map_err(|e| file_action_error(native_text("browser"), &e))?;
                Ok(json!({ "ok": true }))
            }
            "hub.runtimeStatus" => Ok(state.hub.runtime_status(ver)),
            "hub.applyUiHotfix" => state.hub.apply_ui_hotfix(ver).await,
            "hub.reloadUi" => {
                let profile = state.core.profile_dir();
                if let Some(active_ver) = quark_core::hot_ui::prepare_boot(&profile, ver) {
                    arm_hot_ui_watchdog(
                        app.clone(),
                        window.clone(),
                        profile,
                        state.hot_ui_confirmed.clone(),
                        state.hot_ui_active.clone(),
                        state.hot_ui_generation.clone(),
                        state.hub.clone(),
                    );
                    window.navigate(hot_ui_entry_url()).map_err(shell_error)?;
                    sync_floating_windows_ui_origin(app, true);
                    Ok(json!({ "ok": true, "mode": "hot-ui", "version": active_ver }))
                } else {
                    state.hot_ui_generation.fetch_add(1, Ordering::SeqCst);
                    state.hot_ui_active.store(false, Ordering::SeqCst);
                    window
                        .navigate(builtin_ui_entry_url())
                        .map_err(shell_error)?;
                    sync_floating_windows_ui_origin(app, false);
                    Ok(json!({ "ok": true, "mode": "builtin", "version": ver }))
                }
            }
            "hub.uiReady" => {
                if window.label() == "main" {
                    let helper_confirmed = report_update_ready();
                    let version_confirmed = update_receipt::confirm(&state.core.profile_dir(), ver);
                    if helper_confirmed || version_confirmed {
                        record_update_phase(&state.hub, "restart_ready", None);
                    }
                }
                state.hot_ui_generation.fetch_add(1, Ordering::SeqCst);
                state.hot_ui_confirmed.store(true, Ordering::SeqCst);
                let st = quark_core::hot_ui::mark_boot_ready(&state.core.profile_dir(), ver);
                Ok(json!({
                    "ok": true,
                    "activeVersion": st.active_version,
                    "tuning": state.core.tuning().to_value()
                }))
            }
            "hub.rollbackUi" => {
                let blacklist = params["blacklist"].as_bool().unwrap_or(false);
                quark_core::hot_ui::rollback(&state.core.profile_dir(), ver, blacklist);
                state.hot_ui_generation.fetch_add(1, Ordering::SeqCst);
                state.hot_ui_active.store(false, Ordering::SeqCst);
                window
                    .navigate(builtin_ui_entry_url())
                    .map_err(shell_error)?;
                sync_floating_windows_ui_origin(app, false);
                Ok(json!({ "ok": true, "rolledBack": true }))
            }
            "hub.sendTelemetry" => state.hub.send_telemetry(ver, params).await,
            "hub.flushTelemetry" => state.hub.flush_transfer_telemetry(ver).await,
            "hub.submitFeedback" => {
                let mut payload = params;
                if payload["includeLogs"].as_bool() == Some(true) {
                    if let Some(obj) = payload.as_object_mut() {
                        let active = collect_active_transfer_hints(&state.transfers);
                        if !active.is_empty() {
                            obj.insert("activeTransfers".into(), Value::Array(active));
                        }
                    }
                }
                state.hub.submit_feedback(ver, payload).await
            }
            "hub.listFeedback" => state.hub.list_feedback_paged(params).await,
            "hub.replyFeedback" => state.hub.reply_feedback(params).await,
            "hub.logPreview" => {
                let active = collect_active_transfer_hints(&state.transfers);
                let slice = (!active.is_empty()).then_some(active.as_slice());
                Ok(json!({ "logs": state.hub.feedback_log_preview(slice), "calls": state.hub.call_summary() }))
            }
            "hub.recordEvent" => {
                quark_core::diagnostics::record_renderer_event(&state.hub, &params);
                Ok(json!({ "ok": true }))
            }
            _ => Err(Error::new("INVALID_ARG", "未知服务接口")),
        };
    }
    if method == "transfer.openItem" {
        let id = params["id"].as_str().unwrap_or_default();
        let task = state.transfers.task_status(id)?;
        let local_path = task["localPath"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let local_dir = task["localDir"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let path = match (local_path, local_dir) {
            (Some(p), _) if p.exists() => p,
            (_, Some(d)) if d.exists() => d,
            (Some(p), _) => p,
            (None, Some(d)) => d,
            (None, None) => return Err(Error::new("NOT_FOUND", "本地路径不存在")),
        };
        return open_local(path, true).await;
    }
    struct LogoutGuard(Arc<AtomicBool>);
    impl Drop for LogoutGuard {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    let (_account_guard, _logout_guard) = if method == "auth.logout" {
        state.logging_out.store(true, Ordering::SeqCst);
        let guard = LogoutGuard(state.logging_out.clone());
        (Some(state.account_control.lock().await), Some(guard))
    } else if method == "settings.set" && params.get("floatingUnarchiveWindow").is_some() {
        (Some(state.account_control.lock().await), None)
    } else {
        (None, None)
    };
    if method == "auth.logout" {
        reset_unarchive_progress(app, state);
        cancel_web_login(app, state);
        state.core.call("auth.qrCancel", json!({"force":true})).await?;
        state.transfers.pause_all().await?;
    }
    let before_call = state.core.session_generation();
    let mut result = if method.starts_with("agent.") || method.starts_with("chat.") {
        // 事件回调：对话过程中的工具进度实时推送到界面（事件不含凭据）。
        let event_handle = app.clone();
        let event: quark_agent::chat::EventCallback = Arc::new(move |ev: Value| {
            let _ = event_handle.emit_to("main", "qk:chat-event", ev);
        });
        state.agent.call(method, params, Some(event)).await
    } else if matches!(method, "settings.set" | "features.applyPreset") {
        state.features.apply(method, params).await
    } else if method.starts_with("transfer.") {
        quark_app::transfer_call(&state.core, &state.transfers, method, params).await
    } else {
        state.core.call(method, params).await
    };
    if method == "auth.logout" && result.is_ok() {
        // 必须在 state.core.call("auth.logout") 递增 session_generation 之后再清空 Agent 内存态，
        // 消除在途 chat.send() 在登出窗口内回写旧账号消息的竞态。
        state.agent.reset_for_account_change().await;
        state.transfers.notify_change();
    }
    if method == "auth.qrPoll"
        && result
            .as_ref()
            .is_ok_and(|v| v["state"].as_str() == Some("ok"))
    {
        let _account_guard = state.account_control.lock().await;
        state.core.ensure_session(before_call.wrapping_add(1))?;
        if state.logging_out.load(Ordering::SeqCst) {
            return Err(Error::new("ABORTED", "正在退出登录"));
        }
        state.transfers.pause_all().await?;
        reset_unarchive_progress(app, state);
        state.agent.reset_for_account_change().await;
        let _ = state.core.call("auth.getUserInfo", Value::Null).await;
        if let Ok(auth) = state.core.call("auth.status", Value::Null).await {
            if let Ok(ref mut val) = result {
                val["fastCredReady"] = auth["fastCredReady"].clone();
                val["account"] = auth;
            }
            // The common auth notification below publishes this state once.
        }
        state.transfers.notify_change();
    }
    if method == "coupon.consume" {
        if let Ok(ref res) = result {
            if res["effective"] == true {
                let ratio = res["accelRatio"].as_f64().filter(|r| *r > 0.0).unwrap_or(2.0);
                let task_id = res["taskId"].as_str();
                state.transfers.mark_active_downloads_coupon(task_id, ratio);
            }
        }
    }
    if matches!(method, "settings.set" | "features.applyPreset") {
        if let Ok(ref saved) = result {
            state.transfers.notify_scheduler();
            if let Some(ball) = saved.get("floatingTransferBall").and_then(|v| v.as_bool()) {
                sync_floating_window(app, "float-ball", ball);
            }
            if let Some(unarch) = saved.get("floatingUnarchiveWindow").and_then(|v| v.as_bool()) {
                let unarch = unarch && saved["cloudArchiveEnabled"] == true;
                if !unarch {
                    reset_unarchive_progress(app, state);
                }
                sync_floating_window(app, "float-unarchive", unarch);
            }
            if let Some(theme) = saved.get("theme").and_then(|v| v.as_str()) {
                let _ = app.emit_to("float-ball", "qk:theme-changed", theme);
                let _ = app.emit_to("float-unarchive", "qk:theme-changed", theme);
            }
        }
    }
    if method.starts_with("auth.")
        || result
            .as_ref()
            .err()
            .is_some_and(|e| e.code == "NEED_LOGIN")
    {
        if let Ok(auth) = state.core.call("auth.status", Value::Null).await {
            let _ = app.emit_to("main", "qk:auth-changed", auth);
        }
    }
    result
}

fn collect_active_transfer_hints(transfers: &TransferManager) -> Vec<Value> {
    transfers
        .snapshot()
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| matches!(t["status"].as_str(), Some("running" | "pending")))
        .take(6)
        .map(|t| {
            json!({
                "kind": t["kind"],
                "sizeBytes": t["size"],
                "transferredBytes": t["transferred"],
                "speedBps": t["speed"],
            })
        })
        .collect()
}

fn reset_unarchive_progress(app: &tauri::AppHandle, state: &State) {
    if let Ok(mut cached) = state.last_unarchive.lock() {
        *cached = None;
    }
    let _ = app.emit_to("float-unarchive", "qk:unarchive-progress", Value::Null);
}

// Lifecycle changes are serialized by account_control. A delayed Drop may only release
// the generation that acquired the slot, even if QR and web login alternate quickly.
#[derive(Default)]
struct WebLogin {
    next: AtomicU64,
    owner: AtomicU64,
}

impl WebLogin {
    fn active(&self) -> bool { self.owner.load(Ordering::SeqCst) != 0 }
    fn acquire(&self) -> std::result::Result<LoginLease<'_>, u64> {
        let generation = self.next.fetch_add(1, Ordering::SeqCst).wrapping_add(1).max(1);
        self.owner.compare_exchange(0, generation, Ordering::SeqCst, Ordering::SeqCst)?;
        Ok(LoginLease { slot: self, generation })
    }
    fn cancel(&self) -> u64 { self.owner.swap(0, Ordering::SeqCst) }
}

struct LoginLease<'a> {
    slot: &'a WebLogin,
    generation: u64,
}
impl LoginLease<'_> {
    fn current(&self) -> bool { self.slot.owner.load(Ordering::SeqCst) == self.generation }
}
impl Drop for LoginLease<'_> {
    fn drop(&mut self) {
        let _ = self.slot.owner.compare_exchange(self.generation, 0, Ordering::SeqCst, Ordering::SeqCst);
    }
}

fn cancel_web_login(app: &tauri::AppHandle, state: &State) {
    let owner = state.login.cancel();
    if owner != 0 {
        if let Some(window) = app.get_webview_window(&format!("login-{owner}")) {
            let _ = window.close();
        }
    }
}

async fn login(app: tauri::AppHandle, state: State) -> Result<Value> {
    let guard = state.account_control.lock().await;
    if state.logging_out.load(Ordering::SeqCst) {
        return Err(Error::new("ABORTED", "正在退出登录"));
    }
    let lease = match state.login.acquire() {
        Ok(lease) => lease,
        Err(owner) => {
            if let Some(window) = app.get_webview_window(&format!("login-{owner}")) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            let mut auth = state.core.call("auth.status", Value::Null).await?;
            auth["loginPending"] = json!(true);
            return Ok(auth);
        }
    };
    state.core.call("auth.qrCancel", json!({"force":true})).await?;
    let session = state.core.session_generation();
    let label = format!("login-{}", lease.generation);
    let window = tauri::WebviewWindowBuilder::new(
        &app,
        label.clone(),
        tauri::WebviewUrl::External("https://pan.quark.cn/".parse().unwrap()),
    )
    .title(native_text("login"))
    .inner_size(1000., 760.)
    .incognito(true)
    .on_navigation(|url| {
        url.scheme() == "https"
            && url.host_str().is_some_and(|h| {
                h == "quark.cn" || h.ends_with(".quark.cn") || h == "uc.cn" || h.ends_with(".uc.cn")
            })
    })
    .build()
    .map_err(shell_error)?;
    drop(guard);
    let is_current_login = || lease.current() && !state.logging_out.load(Ordering::SeqCst)
        && app.get_webview_window(&label).is_some();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
    let result=async {
        let mut last=String::new();
        while tokio::time::Instant::now()<deadline {
            if !is_current_login() { return Err(Error::new("ABORTED", "登录已取消")); }
            tokio::time::sleep(Duration::from_millis(1500)).await;
            if !is_current_login() { return Err(Error::new("ABORTED", "登录已取消")); }
            let w = window.clone();
            // Cookie APIs may block on WebView2; never call them on the UI thread.
            let cookies = tauri::async_runtime::spawn_blocking(move || w.cookies())
                .await
                .map_err(shell_error)?;
            if !is_current_login() { return Err(Error::new("ABORTED", "登录已取消")); }
            let cookies = cookies.map_err(shell_error)?;
            let items:Vec<Value>=cookies.iter().filter(|c|{
                let d=c.domain().unwrap_or("").trim_start_matches('.').to_ascii_lowercase();
                d=="quark.cn"||d.ends_with(".quark.cn")
            }).map(|c|json!({"name":c.name(),"value":c.value(),"domain":c.domain(),"path":c.path().unwrap_or("/"),"httpOnly":c.http_only().unwrap_or(false),"secure":c.secure().unwrap_or(false),"expires":c.expires_datetime().map(|t|t.unix_timestamp())})).collect();
            let header=Core::cookies_for_api(Value::Array(items.clone()))?;
            if header.is_empty()||header==last {continue;}
            let candidate = match state.core.verify_login(Value::Array(items)).await {
                Ok(login) => login,
                Err(e) if e.code == "NEED_LOGIN" || e.http_status == Some(401) => {
                    last = header;
                    continue;
                }
                Err(e) if e.code == "NETWORK" || e.http_status.is_some_and(|s| s >= 500) => continue,
                Err(e) => return Err(e),
            };
            let _account_guard = state.account_control.lock().await;
            state.core.ensure_session(session)?;
            if !is_current_login() { return Err(Error::new("ABORTED", "登录已取消")); }
            // Keep the previous account running until the candidate has been verified.
            let paused = state.transfers.pause_all_returning_ids().await?;
            let committed = if is_current_login() {
                state.core.commit_login(candidate)
            } else {
                Err(Error::new("ABORTED", "登录已取消"))
            };
            if let Err(err) = committed {
                if !state.logging_out.load(Ordering::SeqCst) && state.core.ensure_session(session).is_ok() {
                    let _ = state.transfers.resume_ids(&paused).await;
                    state.transfers.notify_change();
                }
                return Err(err);
            }
            reset_unarchive_progress(&app, &state);
            state.agent.reset_for_account_change().await;
            let _ = state.core.call("auth.getUserInfo", Value::Null).await;
            let auth = state.core.call("auth.status", Value::Null).await?;
            if !lease.current() {
                return Err(Error::new("ABORTED", "登录已取消"));
            }
            let _ = app.emit_to("main", "qk:auth-changed", &auth);
            #[cfg(debug_assertions)]
            if let Some(path) = std::env::var_os("QK_AUTH_REPORT") {
                let _ = std::fs::write(path, serde_json::to_vec(&json!({"loggedIn":auth["loggedIn"],"identified":state.core.account_key().is_some()})).unwrap_or_default());
            }
            return Ok(auth);
        }
        Err(Error::new("TIMEOUT","登录超时，请重新登录"))
    }.await;
    if !lease.current() {
        return Err(Error::new("ABORTED", "登录已取消"));
    }
    let _ = window.clear_all_browsing_data();
    let _ = window.close();
    result
}

#[cfg(any(target_os = "windows", test))]
fn windows_explorer_select_arg(path: &std::path::Path) -> Result<String> {
    let raw_cow = path.to_string_lossy();
    let normalized = if let Some(rest) = raw_cow.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw_cow.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw_cow.into_owned()
    };
    let raw = normalized.as_str();
    if raw.is_empty()
        || raw.contains('"')
        || raw.contains('\0')
        || raw.contains('\r')
        || raw.contains('\n')
    {
        return Err(Error::new(
            "INVALID_ARG",
            "路径包含非法字符，无法在资源管理器中定位",
        ));
    }
    // 剥离非根路径的尾随反斜杠/斜杠，避免 `...\"` 触发 Windows CommandLineToArgvW 引号转义。
    let trimmed = raw.trim_end_matches(['\\', '/']);
    let bytes = trimmed.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        // 盘符根（如 C:\）不含空格/逗号，直接不加引号传 /select,C:\ 避免尾部裸 \" 转义。
        return Ok(format!("/select,{trimmed}\\"));
    }
    if trimmed.is_empty() {
        return Err(Error::new(
            "INVALID_ARG",
            "路径无效，无法在资源管理器中定位",
        ));
    }
    Ok(format!("/select,\"{trimmed}\""))
}

#[cfg(any(target_os = "windows", test))]
fn windows_explorer_exit_ok(code: Option<i32>) -> bool {
    // Windows explorer.exe 委派给已运行外壳进程时正常返回退出码 1。
    matches!(code, Some(0) | Some(1))
}

fn create_private_update_stage(parent: &std::path::Path) -> Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix("qdl-update-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let staging = builder
        .tempdir_in(parent)
        .map_err(|e| Error::new("IO", format!("无法创建安装暂存目录：{e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(staging.path(), std::fs::Permissions::from_mode(0o700))
            .map_err(|e| Error::new("IO", format!("无法设置安装暂存目录权限：{e}")))?;
    }
    Ok(staging)
}

async fn stage_verified_update(
    update: &quark_core::hub::VerifiedUpdate,
    parent: &std::path::Path,
) -> Result<(tempfile::TempDir, PathBuf)> {
    let staging = create_private_update_stage(parent)?;
    let filename = update
        .path()
        .file_name()
        .ok_or_else(|| Error::new("FORBIDDEN", "更新包缺少有效文件名"))?;
    let staged_path = staging.path().join(filename);
    let output = std::fs::File::create_new(&staged_path)
        .map_err(|e| Error::new("IO", format!("无法创建安装暂存文件：{e}")))?;
    update.copy_verified_to(output).await?;
    Ok((staging, staged_path))
}

#[cfg(target_os = "windows")]
fn prune_windows_update_stages(profile: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(profile) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_string_lossy()
            .starts_with("qdl-update-")
            || !entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|time| time.elapsed().ok())
            .is_some_and(|age| age >= Duration::from_secs(7 * 24 * 3600));
        if stale {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

fn take_update_status(profile: &std::path::Path) -> Option<&'static str> {
    let path = profile.join("update-result.txt");
    if !std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file() && meta.len() <= 16) {
        return None;
    }
    let status = match std::fs::read_to_string(&path).ok()?.trim() {
        "restored" => "restored",
        "failed" => "failed",
        _ => return None,
    };
    let _ = std::fs::remove_file(path);
    Some(status)
}

fn report_update_ready() -> bool {
    use std::io::Write;
    let Some(stage) = std::env::var_os("QDL_REPLACEMENT_STAGE")
        .or_else(|| std::env::var_os("QDL_MAC_UPDATE_STAGE"))
        .map(PathBuf::from)
    else {
        return false;
    };
    if !stage.is_absolute()
        || !stage
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with("qdl-update-"))
    {
        return false;
    }
    let Ok(meta) = std::fs::symlink_metadata(&stage) else {
        return false;
    };
    if !meta.is_dir() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
            return false;
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    let tmp = stage.join("ready.tmp");
    let dst = stage.join("ready");
    let written = (|| -> std::io::Result<()> {
        let mut marker = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)?;
        writeln!(marker, "{}", std::process::id())?;
        marker.sync_all()?;
        std::fs::rename(&tmp, &dst)?;
        Ok(())
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written.is_ok()
}

#[cfg(target_os = "macos")]
fn is_readonly_mount(path: &std::path::Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    unsafe {
        let mut st: libc::statfs = std::mem::zeroed();
        if libc::statfs(cpath.as_ptr(), &mut st) != 0 {
            return false;
        }
        (st.f_flags & libc::MNT_RDONLY as u32) != 0
    }
}

#[cfg(target_os = "linux")]
const LINUX_COMPAT_ENV_VARS: &[&str] = &[
    "APPIMAGE",
    "APPDIR",
    "ARGV0",
    "OWD",
    "LD_LIBRARY_PATH",
    "GIO_EXTRA_MODULES",
    "GIO_MODULE_DIR",
    "GTK_PATH",
    "GTK_EXE_PREFIX",
    "GTK_DATA_PREFIX",
    "GTK_THEME",
    "GTK_IM_MODULE_FILE",
    "WEBKIT_EXEC_PATH",
    "GSETTINGS_SCHEMA_DIR",
    "GDK_PIXBUF_MODULE_FILE",
    "QDL_COMPAT_LOADER",
    "WEBKIT_DISABLE_DMABUF_RENDERER",
    "WEBKIT_DISABLE_COMPOSITING_MODE",
    "WEBKIT_SKIA_ENABLE_CPU_RENDERING",
    "GDK_GL",
    "__EGL_VENDOR_LIBRARY_FILENAMES",
    "LIBGL_DRIVERS_PATH",
    "LIBGL_ALWAYS_SOFTWARE",
    "GALLIUM_DRIVER",
    "GCONV_PATH",
];

#[cfg(target_os = "linux")]
fn strip_linux_compat_env(cmd: &mut std::process::Command) {
    for key in LINUX_COMPAT_ENV_VARS {
        cmd.env_remove(key);
    }
}

#[cfg(target_os = "linux")]
fn open_with_clean_env(target: impl AsRef<std::ffi::OsStr>) -> std::io::Result<()> {
    let mut last_err = None;
    for mut cmd in open::commands(target.as_ref()) {
        strip_linux_compat_env(&mut cmd);
        match cmd.status() {
            Ok(status) if status.success() => return Ok(()),
            Ok(status) => {
                last_err = Some(std::io::Error::other(format!(
                    "open command exited with status {status}"
                )));
            }
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("no opener command available")))
}

#[cfg(target_os = "linux")]
fn linux_relaunch_flags() -> (bool, Vec<String>) {
    let mut extract_and_run = std::env::var_os("APPIMAGE_EXTRACT_AND_RUN")
        .is_some_and(|v| v == "1")
        || std::env::var_os("APPDIR")
            .and_then(|v| v.into_string().ok())
            .is_some_and(|s| s.contains("appimage_extracted_"));
    let mut flags = Vec::new();
    for arg in std::env::args_os().skip(1) {
        if let Some(s) = arg.to_str() {
            match s {
                "--appimage-extract-and-run" => extract_and_run = true,
                "--linux-x11" | "--linux-software-rendering" if !flags.iter().any(|x| x == s) => {
                    flags.push(s.to_string());
                }
                _ => {}
            }
        }
    }
    (extract_and_run, flags)
}

fn record_update_phase(hub: &HubClient, phase: &str, elapsed: Option<Duration>) {
    let level = if matches!(phase, "rollback" | "failed") { "warn" } else { "info" };
    hub.record_event_rich(level, "hub", Some("UPDATE_FLOW"), "", None, None,
        elapsed.map(|duration| duration.as_millis() as u64), Some(json!({"phase":phase})));
}

fn exit_for_update(app: &tauri::AppHandle) {
    let exit_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(350)).await;
        exit_handle.exit(0);
    });
}

async fn discard_managed_update(state: &State, path: &std::path::Path) {
    let mut package = state.managed_update_package.lock().await;
    if package
        .as_ref()
        .is_some_and(|dir| Some(dir.path()) == path.parent())
    {
        *package = None;
    }
}

async fn install_verified_update(
    state: &tauri::State<'_, State>,
    update: quark_core::hub::VerifiedUpdate,
    silent_install: bool,
) -> Result<Value> {
    #[cfg(target_os = "macos")]
    let _ = silent_install;
    let filename = update
        .path()
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    #[cfg(target_os = "windows")]
    {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use std::os::windows::{fs::MetadataExt, process::CommandExt};

        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let profile = state.core.profile_dir();
        let target = std::env::current_exe().map_err(shell_error)?;
        let silent = silent_install;
        let portable = filename.ends_with("-windows-x64-portable.zip")
            && state.hub.config_info(env!("CARGO_PKG_VERSION"))["recommendedAssetKey"]
                == "windows-x64-portable"
            && std::fs::symlink_metadata(&target)
                .is_ok_and(|meta| meta.is_file() && meta.file_attributes() & 0x400 == 0);
        if filename.ends_with(".exe") || portable {
            let parent = if portable {
                target
                    .parent()
                    .ok_or_else(|| Error::new("SYSTEM", "无法定位便携版所在目录"))?
            } else {
                prune_windows_update_stages(&profile);
                &profile
            };
            let (staging, staged_path) = stage_verified_update(&update, parent).await?;
            let paused_ids = state.transfers.pause_all_returning_ids().await?;
            let use_helper = silent || portable;
            let mut cmd;
            if use_helper {
                let system_root = std::env::var_os("SystemRoot")
                    .filter(|path| std::path::Path::new(path).is_absolute())
                    .ok_or_else(|| Error::new("SYSTEM", "无法定位 Windows 系统目录"))?;
                let powershell = PathBuf::from(system_root)
                    .join("System32")
                    .join("WindowsPowerShell")
                    .join("v1.0")
                    .join("powershell.exe");
                let script = include_str!("windows_update.ps1")
                    .encode_utf16()
                    .flat_map(u16::to_le_bytes)
                    .collect::<Vec<_>>();
                cmd = std::process::Command::new(powershell);
                cmd.args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &STANDARD.encode(script)])
                .creation_flags(CREATE_NO_WINDOW)
                .env(
                    "QDL_UPDATE_KIND",
                    if portable { "portable" } else { "setup" },
                )
                .env("QDL_UPDATE_STAGE", staging.path())
                .env("QDL_UPDATE_SETUP", &staged_path)
                .env("QDL_UPDATE_APP", &target)
                .env("QDL_UPDATE_PARENT", std::process::id().to_string())
                .env("QDL_UPDATE_STATUS", profile.join("update-result.txt"));
            } else {
                cmd = std::process::Command::new(&staged_path);
                cmd.current_dir(staging.path());
            }
            if let Err(e) = cmd.spawn() {
                let _ = state.transfers.resume_ids(&paused_ids).await;
                state.transfers.notify_change();
                return Err(Error::new("SYSTEM", format!("无法启动 Windows 更新：{e}")));
            }
            let _ = staging.keep();
            discard_managed_update(state, update.path()).await;
            return Ok(json!({
                "ok": true,
                "mode": if portable { "inplace_swap" } else { "installer_launched" },
                "restarting": true,
                "message": if use_helper { "正在退出当前版本，更新完成后会重新打开" } else { "已启动安装程序并正在退出当前版本，请按提示完成升级" }
            }));
        }
    }

    #[cfg(target_os = "macos")]
    if filename.ends_with(".zip") {
        let app_bundle = std::env::current_exe().ok().and_then(|exe| {
            exe.ancestors()
                .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
                .map(PathBuf::from)
        });
        if let Some(app_bundle) = app_bundle {
            let bundle_str = app_bundle.to_string_lossy();
            if bundle_str.contains("/AppTranslocation/") || is_readonly_mount(&app_bundle) {
                let revealed = open_local(update.path().to_path_buf(), true).await.is_ok();
                return Ok(json!({
                    "ok": true,
                    "mode": "reveal_translocated",
                    "restarting": false,
                    "revealed": revealed,
                    "message": if revealed {
                        "当前应用位于只读磁盘映像或临时隔离路径，无法原地覆盖升级。已打开下载目录，请先将新版拖入「应用程序」文件夹后再运行。"
                    } else {
                        "当前应用位于只读磁盘映像或临时隔离路径，无法原地覆盖升级；且自动打开下载目录失败，请手动查看更新包后拖入「应用程序」文件夹。"
                    }
                }));
            }
            if let Some(parent) = app_bundle.parent() {
                match stage_verified_update(&update, parent).await {
                    Ok((staging, staged_path)) => {
                        let paused_ids = state.transfers.pause_all_returning_ids().await?;
                        if let Err(e) = std::process::Command::new("/bin/sh")
                            .arg("-c")
                            .arg(include_str!("macos_update.sh"))
                            .arg("qdl-updater")
                            .arg(std::process::id().to_string())
                            .arg(staged_path)
                            .arg(staging.path())
                            .arg(app_bundle)
                            .arg(state.core.profile_dir().join("update-result.txt"))
                            .spawn()
                        {
                            let _ = state.transfers.resume_ids(&paused_ids).await;
                            state.transfers.notify_change();
                            return Err(Error::new("SYSTEM", format!("无法启动应用原位升级：{e}")));
                        }
                        let _ = staging.keep();
                        discard_managed_update(state, update.path()).await;
                        return Ok(json!({
                            "ok": true,
                            "mode": "inplace_swap",
                            "restarting": true,
                            "message": "正在自动替换应用并重启至新版本…"
                        }));
                    }
                    Err(error) if error.code != "IO" => return Err(error),
                    Err(_) => {}
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    if filename.ends_with(".appimage") {
        if let Some(target) = std::env::var_os("APPIMAGE")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && std::fs::symlink_metadata(p).is_ok_and(|m| m.is_file()))
        {
            let parent = target
                .parent()
                .ok_or_else(|| Error::new("SYSTEM", "无法定位 AppImage 所在目录"))?;
            match stage_verified_update(&update, parent).await {
                Ok((staging, staged_path)) => {
                    let paused_ids = state.transfers.pause_all_returning_ids().await?;
                    // Start outside the FUSE mount and give the helper its own process group.
                    use std::os::unix::process::CommandExt;
                    let (extract_and_run, extra_flags) = linux_relaunch_flags();
                    let mut cmd = std::process::Command::new("/bin/sh");
                    cmd.arg("-c")
                        .arg(include_str!("linux_appimage_update.sh"))
                        .arg("qdl-appimage-update")
                        .arg(std::process::id().to_string())
                        .arg(staged_path)
                        .arg(staging.path())
                        .arg(&target)
                        .arg(state.core.profile_dir().join("update-result.txt"))
                        .args(&extra_flags)
                        .current_dir(parent)
                        .process_group(0);
                    strip_linux_compat_env(&mut cmd);
                    if extract_and_run {
                        cmd.env("APPIMAGE_EXTRACT_AND_RUN", "1");
                    }
                    if let Err(e) = cmd.spawn() {
                        let _ = state.transfers.resume_ids(&paused_ids).await;
                        state.transfers.notify_change();
                        return Err(Error::new("SYSTEM", format!("无法启动 AppImage 更新：{e}")));
                    }
                    let _ = staging.keep();
                    discard_managed_update(state, update.path()).await;
                    return Ok(json!({
                        "ok": true,
                        "mode": "inplace_swap",
                        "restarting": true,
                        "message": "正在自动替换 AppImage 并打开新版本…"
                    }));
                }
                Err(error) if error.code != "IO" => return Err(error),
                Err(_) => {}
            }
        }
    }

    #[cfg(target_os = "linux")]
    if filename.ends_with(".deb") {
        let target = std::env::current_exe().map_err(shell_error)?;
        if silent_install
            && target == std::path::Path::new("/usr/bin/quark-drive-lite-tauri")
            && std::path::Path::new("/usr/bin/pkcon").is_file()
        {
            let (staging, staged_path) =
                stage_verified_update(&update, &state.core.profile_dir()).await?;
            let paused_ids = state.transfers.pause_all_returning_ids().await?;
            // PackageKit handles dependency resolution and the desktop authorization dialog.
            // Keep the current client open until the system confirms the new package is installed.
            let joined = tauri::async_runtime::spawn_blocking(move || {
                let result = install_deb_with_packagekit(&staged_path);
                drop(staging);
                result
            })
            .await
            .map_err(shell_error);
            let installed = match joined {
                Ok(Ok(ok)) => ok,
                Ok(Err(e)) => {
                    let _ = state.transfers.resume_ids(&paused_ids).await;
                    state.transfers.notify_change();
                    return Err(e);
                }
                Err(e) => {
                    let _ = state.transfers.resume_ids(&paused_ids).await;
                    state.transfers.notify_change();
                    return Err(e);
                }
            };
            if !installed {
                let _ = state.transfers.resume_ids(&paused_ids).await;
                state.transfers.notify_change();
                return Err(Error::new(
                    "INSTALL_FAILED",
                    "系统未完成安装，当前应用仍可使用。可重试或选择「立即打开安装包」。",
                ));
            }
            discard_managed_update(state, update.path()).await;
            use std::os::unix::process::CommandExt;
            let (_extract_and_run, extra_flags) = linux_relaunch_flags();
            std::process::Command::new("/bin/sh")
                .args([
                    "-c",
                    r#"pid=$1; target=$2; shift 2
for i in $(/usr/bin/seq 1 120); do
    if ! kill -0 "$pid" 2>/dev/null; then exec "$target" "$@"; fi
    /bin/sleep 0.25
done"#,
                    "qdl-deb-relaunch",
                ])
                .arg(std::process::id().to_string())
                .arg(target)
                .args(&extra_flags)
                .process_group(0)
                .spawn()
                .map_err(|e| {
                    Error::new("SYSTEM", format!("系统安装已完成，请重新打开应用：{e}"))
                })?;
            return Ok(json!({
                "ok": true, "mode": "installer_launched", "restarting": true,
                "message": "系统安装已完成，正在打开新版本…"
            }));
        }

        update.verify().await?;
        if open_local(update.path().to_path_buf(), false).await.is_ok() {
            return Ok(json!({
                "ok": true, "mode": "installer_opened", "restarting": false,
                "message": "已将安装包交给系统，请完成系统确认后重新打开应用"
            }));
        }
    }

    #[cfg(target_os = "linux")]
    if filename.ends_with(".rpm") {
        let target = std::env::current_exe().map_err(shell_error)?;
        if silent_install
            && target == std::path::Path::new("/usr/bin/quark-drive-lite-tauri")
            && std::path::Path::new("/usr/bin/pkcon").is_file()
            && std::path::Path::new("/usr/bin/rpm").is_file()
        {
            let (staging, staged_path) =
                stage_verified_update(&update, &state.core.profile_dir()).await?;
            let paused_ids = state.transfers.pause_all_returning_ids().await?;
            let joined = tauri::async_runtime::spawn_blocking(move || {
                let result = install_rpm_with_packagekit(&staged_path);
                drop(staging);
                result
            })
            .await
            .map_err(shell_error);
            let installed = match joined {
                Ok(Ok(ok)) => ok,
                Ok(Err(e)) => {
                    let _ = state.transfers.resume_ids(&paused_ids).await;
                    state.transfers.notify_change();
                    return Err(e);
                }
                Err(e) => {
                    let _ = state.transfers.resume_ids(&paused_ids).await;
                    state.transfers.notify_change();
                    return Err(e);
                }
            };
            if !installed {
                let _ = state.transfers.resume_ids(&paused_ids).await;
                state.transfers.notify_change();
                return Err(Error::new(
                    "INSTALL_FAILED",
                    "系统未完成安装，当前应用仍可使用。可重试或选择「立即打开安装包」。",
                ));
            }
            discard_managed_update(state, update.path()).await;
            use std::os::unix::process::CommandExt;
            let (_extract_and_run, extra_flags) = linux_relaunch_flags();
            std::process::Command::new("/bin/sh")
                .args([
                    "-c",
                    r#"pid=$1; target=$2; shift 2
for i in $(/usr/bin/seq 1 120); do
    if ! kill -0 "$pid" 2>/dev/null; then exec "$target" "$@"; fi
    /bin/sleep 0.25
done"#,
                    "qdl-rpm-relaunch",
                ])
                .arg(std::process::id().to_string())
                .arg(target)
                .args(&extra_flags)
                .process_group(0)
                .spawn()
                .map_err(|e| {
                    Error::new("SYSTEM", format!("系统安装已完成，请重新打开应用：{e}"))
                })?;
            return Ok(json!({
                "ok": true, "mode": "installer_launched", "restarting": true,
                "message": "系统安装已完成，正在打开新版本…"
            }));
        }

        update.verify().await?;
        if open_local(update.path().to_path_buf(), false).await.is_ok() {
            return Ok(json!({
                "ok": true, "mode": "installer_opened", "restarting": false,
                "message": "已将安装包交给系统，请完成系统确认后重新打开应用"
            }));
        }
    }

    update.verify().await?;
    open_local(update.path().to_path_buf(), true).await?;
    #[cfg(target_os = "windows")]
    let message = "已在资源管理器中定位便携版压缩包，解压覆盖即可完成升级";
    #[cfg(target_os = "macos")]
    let message = "已在访达中定位更新包，解压替换即可升级";
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let message = "已在文件管理器中定位更新包，请安装升级";
    Ok(json!({
        "ok": true,
        "mode": "revealed",
        "restarting": false,
        "message": message
    }))
}

#[cfg(target_os = "linux")]
fn install_deb_with_packagekit(path: &std::path::Path) -> Result<bool> {
    const PACKAGE: &str = "quark-drive-lite";
    let control = |field: &str| {
        std::process::Command::new("/usr/bin/dpkg-deb")
            .arg("-f")
            .arg(path)
            .arg(field)
            .output()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .map(|value| value.trim().to_owned())
    };
    let version = control("Version")
        .filter(|version| quark_core::hub::version_is_newer(version, env!("CARGO_PKG_VERSION")))
        .ok_or_else(|| Error::new("INVALID_MANIFEST", "更新包版本与当前版本不匹配"))?;
    if control("Package").as_deref() != Some(PACKAGE) {
        return Err(Error::new(
            "INVALID_MANIFEST",
            "更新包与系统已安装的软件不一致",
        ));
    }
    let mut command = std::process::Command::new("/usr/bin/pkcon");
    command.args(["--noninteractive", "--allow-untrusted"]);
    // Debian treats a dash as a packaging revision. A newer stable app can sort before
    // its Beta in dpkg. The signed package version must already be newer as an app.
    if !version.contains('-') && env!("CARGO_PKG_VERSION").starts_with(&format!("{version}-")) {
        command.arg("--allow-downgrade");
    }
    let status = command
        .arg("install-local")
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(shell_error)?;
    if !status.success() {
        return Ok(false);
    }
    let installed = std::process::Command::new("/usr/bin/dpkg-query")
        .args(["-W", "-f=${Status}\n${Version}\n", PACKAGE])
        .output()
        .map_err(shell_error)?;
    let expected = format!("install ok installed\n{version}");
    Ok(installed.status.success()
        && String::from_utf8_lossy(&installed.stdout).trim_end() == expected)
}

#[cfg(target_os = "linux")]
fn install_rpm_with_packagekit(path: &std::path::Path) -> Result<bool> {
    const PACKAGE: &str = "quark-drive-lite";
    let query = |fmt: &str| {
        std::process::Command::new("/usr/bin/rpm")
            .args(["-qp", "--qf", fmt])
            .arg(path)
            .output()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .map(|value| value.trim().to_owned())
    };
    let raw_version = query("%{VERSION}")
        .filter(|v| !v.is_empty())
        .ok_or_else(|| Error::new("INVALID_MANIFEST", "更新包版本与当前版本不匹配"))?;
    let normalized = raw_version.replace('~', "-");
    if !quark_core::hub::version_is_newer(&normalized, env!("CARGO_PKG_VERSION")) {
        return Err(Error::new("INVALID_MANIFEST", "更新包版本与当前版本不匹配"));
    }
    if query("%{NAME}").as_deref() != Some(PACKAGE) {
        return Err(Error::new(
            "INVALID_MANIFEST",
            "更新包与系统已安装的软件不一致",
        ));
    }
    let mut command = std::process::Command::new("/usr/bin/pkcon");
    command.args(["--noninteractive", "--allow-untrusted"]);
    if !normalized.contains('-') && env!("CARGO_PKG_VERSION").starts_with(&format!("{normalized}-")) {
        command.arg("--allow-downgrade");
    }
    let status = command
        .arg("install-local")
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(shell_error)?;
    if !status.success() {
        return Ok(false);
    }
    let installed = std::process::Command::new("/usr/bin/rpm")
        .args(["-q", "--qf", "%{VERSION}\n", PACKAGE])
        .output()
        .map_err(shell_error)?;
    Ok(installed.status.success()
        && String::from_utf8_lossy(&installed.stdout).trim() == raw_version)
}

async fn open_local(path: PathBuf, reveal: bool) -> Result<Value> {
    let action = native_text(if reveal { "reveal" } else { "open" });
    if !path.is_absolute() || !path.try_exists().map_err(|e| file_action_error(action, &e))? {
        return Err(Error::new("NOT_FOUND", native_text("not_found")));
    }
    #[cfg(target_os = "linux")]
    if reveal && linux_desktop::show_item(&path).await.is_ok() {
        return Ok(Value::Null);
    }
    tauri::async_runtime::spawn_blocking(move || {
        if reveal {
            #[cfg(target_os = "macos")]
            {
                let status = std::process::Command::new("/usr/bin/open")
                    .arg("-R")
                    .arg(&path)
                    .status()
                    .map_err(|e| file_action_error(action, &e))?;
                if !status.success() {
                    return Err(Error::new(
                        "SYSTEM",
                        status.code().map_or_else(|| action.to_string(), |code| format!("{action} ({code})")),
                    ));
                }
                return Ok(());
            }
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                let explorer = std::env::var_os("SystemRoot")
                    .filter(|p| std::path::Path::new(p).is_absolute())
                    .map(|p| PathBuf::from(p).join("explorer.exe"))
                    .filter(|p| p.is_file())
                    .unwrap_or_else(|| PathBuf::from("explorer.exe"));
                let arg = windows_explorer_select_arg(&path)?;
                let status = std::process::Command::new(explorer)
                    .raw_arg(&arg)
                    .status()
                    .map_err(|e| file_action_error(action, &e))?;
                if !(status.success() || windows_explorer_exit_ok(status.code())) {
                    return Err(Error::new(
                        "SYSTEM",
                        status.code().map_or_else(|| action.to_string(), |code| format!("{action} ({code})")),
                    ));
                }
                return Ok(());
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                let folder = if path.is_dir() {
                    path.as_path()
                } else {
                    path.parent().unwrap_or(&path)
                };
                #[cfg(target_os = "linux")]
                return open_with_clean_env(folder).map_err(|e| file_action_error(action, &e));
                #[cfg(not(target_os = "linux"))]
                return open::that(folder).map_err(|e| file_action_error(action, &e));
            }
        }
        #[cfg(target_os = "linux")]
        return open_with_clean_env(&path).map_err(|e| file_action_error(action, &e));
        #[cfg(not(target_os = "linux"))]
        open::that(path).map_err(|e| file_action_error(action, &e))
    })
    .await
    .map_err(|_| Error::new("SYSTEM", action))??;
    Ok(Value::Null)
}

async fn dialog(
    app: &tauri::AppHandle,
    window: &tauri::WebviewWindow,
    method: &str,
    params: Value,
) -> Result<Value> {
    if matches!(method, "dialog.openPath" | "dialog.showInFolder") {
        return open_local(
            PathBuf::from(params["path"].as_str().unwrap_or("")),
            method == "dialog.showInFolder",
        )
        .await;
    }
    #[cfg(target_os = "linux")]
    {
        let _ = window;
        return linux_desktop::dialog(app, method, params).await;
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        platform_dialog(window, method, params).await
    }
}

#[cfg(not(target_os = "linux"))]
async fn platform_dialog(
    window: &tauri::WebviewWindow,
    method: &str,
    params: Value,
) -> Result<Value> {
    let picker = |title| {
        let mut picker = rfd::AsyncFileDialog::new().set_parent(window).set_title(title);
        if let Some(p) = params["defaultPath"].as_str().filter(|s| !s.is_empty()) {
            picker = picker.set_directory(p);
        }
        picker
    };
    match method {
        "dialog.pickFiles" => Ok(json!(picker(native_text("pick_files"))
            .pick_files()
            .await
            .unwrap_or_default()
            .iter()
            .map(|h| h.path().to_string_lossy().to_string())
            .collect::<Vec<_>>())),
        "dialog.pickDirs" => Ok(json!(picker(desktop_locale::pick_dirs_title(&params))
            .pick_folders()
            .await
            .unwrap_or_default()
            .iter()
            .map(|h| h.path().to_string_lossy().to_string())
            .collect::<Vec<_>>())),
        "dialog.saveDir" => Ok(json!(picker(desktop_locale::directory_picker_title(&params))
            .pick_folder()
            .await
            .map(|h| h.path().to_string_lossy().to_string()))),
        "dialog.confirm" => {
            let (title, message, detail) = desktop_locale::confirmation(&params);
            #[cfg(target_os = "macos")]
            let ok = desktop_locale::macos_text("Common", "OK", native_text("ok"));
            #[cfg(target_os = "macos")]
            let buttons = rfd::MessageButtons::OkCancelCustom(
                ok.clone(),
                desktop_locale::macos_text("Common", "Cancel", native_text("cancel")),
            );
            #[cfg(not(target_os = "macos"))]
            let buttons = rfd::MessageButtons::OkCancel;
            let result = rfd::AsyncMessageDialog::new()
                .set_parent(window)
                .set_title(title)
                .set_description(if detail.is_empty() { message.to_owned() } else { format!("{message}\n{detail}") })
                .set_buttons(buttons)
                .show()
                .await;
            #[cfg(target_os = "macos")]
            let confirmed = matches!(result, rfd::MessageDialogResult::Custom(label) if label == ok);
            #[cfg(not(target_os = "macos"))]
            let confirmed = result == rfd::MessageDialogResult::Ok;
            Ok(json!(confirmed))
        }
        _ => Err(Error::new("INVALID_ARG", "未知系统操作")),
    }
}

#[tauri::command]
async fn smoke_report(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    report: Value,
) -> Result<()> {
    if !cfg!(debug_assertions) || !trusted(&window) {
        return Err(Error::new("FORBIDDEN", "仅开发验收可用"));
    }
    if let Some(path) = std::env::var_os("QK_SMOKE_REPORT") {
        std::fs::write(
            path,
            serde_json::to_vec_pretty(&report).map_err(shell_error)?,
        )
        .map_err(shell_error)?;
        if std::env::var_os("QK_SMOKE_EXIT").is_some() {
            app.exit(0);
        }
    }
    Ok(())
}

fn show_startup_notice(title: &str, message: &str, is_error: bool) {
    eprintln!("[quark-drive-lite] {title}: {message}");
    if std::env::var_os("QK_SMOKE_REPORT").is_some() {
        return;
    }
    #[cfg(not(target_os = "linux"))]
    {
        #[cfg(target_os = "macos")]
        let buttons = rfd::MessageButtons::OkCustom(desktop_locale::macos_text(
            "Common", "OK", native_text("ok"),
        ));
        #[cfg(not(target_os = "macos"))]
        let buttons = rfd::MessageButtons::Ok;
        rfd::MessageDialog::new()
            .set_title(title)
            .set_description(message)
            .set_level(if is_error {
                rfd::MessageLevel::Error
            } else {
                rfd::MessageLevel::Info
            })
            .set_buttons(buttons)
            .show();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = is_error;
        let mut cmd = std::process::Command::new("notify-send");
        strip_linux_compat_env(&mut cmd);
        let _ = cmd
            .args(["--app-name", "Quark Drive Lite"])
            .arg(title)
            .arg(message)
            .status();
    }
}

fn exit_startup_gracefully(app: &tauri::App, already_running: bool, message: &str) -> ! {
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }
    show_startup_notice(
        native_text(if already_running { "running_title" } else { "error_title" }),
        message,
        !already_running,
    );
    std::process::exit(if already_running { 0 } else { 1 });
}

// This marker distinguishes an interrupted session from a confirmed panic.
// Only a fixed byte sequence is stored, and the exclusive profile lock is held.
fn mark_session(profile: &std::path::Path) -> bool {
    let path = profile.join(".desktop-running");
    let previous = std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() == 3)
        && std::fs::read(&path).is_ok_and(|b| b == b"v1\n");
    if let Ok(mut f) = tempfile::NamedTempFile::new_in(profile) {
        use std::io::Write;
        if f.write_all(b"v1\n").is_ok() { let _ = f.persist(path); }
    }
    previous
}

fn finish_session(profile: &std::path::Path) {
    let _ = std::fs::remove_file(profile.join(".desktop-running"));
}

fn main() {
    let begun = std::time::Instant::now();
    #[cfg(target_os = "linux")]
    linux_desktop::configure_rendering();
    let context=tauri::generate_context!();
    #[cfg(debug_assertions)]
    let context = {
        let mut context = context;
        if std::env::var_os("QK_SMOKE_REPORT").is_some()
            && std::env::var_os("QK_SMOKE_DESKTOP").is_none()
            && std::env::var_os("QK_SMOKE_VISIBLE").is_none()
        {
            for window in &mut context.config_mut().app.windows {
                window.visible = false;
                window.focus = false;
            }
        }
        context
    };
    let app = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("qdl-media", |ctx, request, responder| {
            let core = ctx.app_handle().try_state::<State>().map(|s| s.core.clone());
            let trusted_view = ctx.webview_label() == "main";
            tauri::async_runtime::spawn(async move {
                let part = match core {
                    Some(core) if trusted_view && matches!(request.method().as_str(), "GET" | "HEAD") => {
                        let range = request.headers().get("range").and_then(|v| v.to_str().ok());
                        core.preview_part(request.uri().path().trim_start_matches('/'),range,request.method()=="HEAD").await
                    }
                    _ => quark_core::preview::Part::error(403),
                };
                let mut response = tauri::http::Response::builder()
                    .status(part.status).header("Content-Type",part.mime)
                    .header("Accept-Ranges","bytes").header("Content-Length",part.length)
                    .header("Cache-Control","no-store").header("X-Content-Type-Options","nosniff");
                if let Some(range)=part.content_range { response=response.header("Content-Range",range); }
                responder.respond(response.body(part.bytes).unwrap_or_default());
            });
        })
        .register_uri_scheme_protocol("qdl-ui", |ctx, request| {
            let profile = ctx
                .app_handle()
                .try_state::<State>()
                .map(|s| s.core.profile_dir());
            if let Some(dir) = profile {
                if let Some((bytes, mime)) =
                    quark_core::hot_ui::read_verified_asset(&dir, request.uri().path())
                {
                    if let Ok(resp) = tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header("Cache-Control", "no-store")
                        .header("X-Content-Type-Options", "nosniff")
                        .header("Content-Security-Policy", HOT_UI_CSP)
                        .body(bytes)
                    {
                        return resp;
                    }
                }
            }
            tauri::http::Response::builder()
                .status(404)
                .header("Content-Type", "text/plain; charset=utf-8")
                .body(b"hot-ui asset not found".to_vec())
                .unwrap()
        })
        .invoke_handler(tauri::generate_handler![qk_call, preview_bytes, smoke_report])
        .setup(move |app| {
            let setup_started = std::time::Instant::now();
            let install_menu = || -> tauri::Result<()> {
                #[cfg(target_os = "macos")]
                let file_label = desktop_locale::macos_text("MenuCommands", "File", native_text("file"));
                #[cfg(not(target_os = "macos"))]
                let file_label = native_text("file");
                let file_menu = tauri::menu::SubmenuBuilder::new(app, file_label)
                    .quit_with_text(native_text("quit"))
                    .build()?;
                #[cfg(target_os = "macos")]
                let app_menu = {
                    let menu_text = |key, fallback| desktop_locale::macos_text("MenuCommands", key, native_text(fallback));
                    let edit_menu = tauri::menu::SubmenuBuilder::new(app, native_text("edit"))
                        .undo_with_text(native_text("undo"))
                        .redo_with_text(native_text("redo"))
                        .separator()
                        .cut_with_text(menu_text("Cut", "cut"))
                        .copy_with_text(menu_text("Copy", "copy"))
                        .paste_with_text(menu_text("Paste", "paste"))
                        .select_all_with_text(menu_text("Select All", "select_all"))
                        .build()?;
                    tauri::menu::MenuBuilder::new(app)
                        .item(&file_menu)
                        .item(&edit_menu)
                        .build()?
                };
                #[cfg(not(target_os = "macos"))]
                let app_menu = tauri::menu::MenuBuilder::new(app)
                    .item(&file_menu)
                    .build()?;
                app.set_menu(app_menu).map(|_| ())
            };
            if install_menu().is_err() {
                exit_startup_gracefully(app, false, native_text("desktop_init"));
            }
            let profile_start = std::time::Instant::now();
            let override_path = std::env::var_os("QK_PROFILE_DIR").map(PathBuf::from);
            let default = app.path().app_data_dir().unwrap_or_else(|_| {
                exit_startup_gracefully(app, false, native_text("profile_path"));
            });
            let config = app.path().app_config_dir().unwrap_or_else(|_| {
                exit_startup_gracefully(app, false, native_text("profile_path"));
            });
            let mut profile_location = profile_location::ProfileLocation::open(default, config, override_path)
                .unwrap_or_else(|err| {
                    if err.code == "PROFILE_IN_USE" {
                        exit_startup_gracefully(app, true, native_text("running_body"));
                    }
                    exit_startup_gracefully(app, false, &err.message);
                });
            let profile = profile_location.path().to_owned();
            if let Ok(meta) = std::fs::symlink_metadata(&profile) {
                if !meta.file_type().is_dir() {
                    exit_startup_gracefully(app, false, native_text("profile_type"));
                }
            }
            if let Err(e) = std::fs::create_dir_all(&profile) {
                exit_startup_gracefully(app, false, &file_action_error(native_text("profile_create"), &e).message);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Err(e) =
                    std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o700))
                {
                    exit_startup_gracefully(app, false, &file_action_error(native_text("profile_permissions"), &e).message);
                }
            }
            let profile_lock = profile_location::lock(&profile.join("app.lock")).unwrap_or_else(|err| {
                if err.code == "PROFILE_IN_USE" {
                    exit_startup_gracefully(app, true, native_text("running_body"));
                }
                exit_startup_gracefully(app, false, &err.message);
            });
            let is_replacement_boot = std::env::var_os("QDL_REPLACEMENT_STAGE").is_some()
                || std::env::var_os("QDL_MAC_UPDATE_STAGE").is_some();
            let profile_lock = if is_replacement_boot && profile_location.has_pending() {
                profile_location.defer_pending("系统更新完成后的下次重启将执行资料目录迁移");
                profile_lock
            } else {
                profile_location.apply_pending(profile_lock)
            };
            let profile = profile_location.path().to_owned();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Err(e) =
                    std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o700))
                {
                    exit_startup_gracefully(app, false, &file_action_error(native_text("profile_permissions"), &e).message);
                }
            }
            quark_core::diagnostics::install_panic_breadcrumb(profile.clone());
            let core_start = std::time::Instant::now();
            let core = match Core::open(profile.clone()) {
                Ok(c) => c,
                Err(e) => exit_startup_gracefully(app, false, &format!("{} ({})", native_text("core_init"), e.code)),
            };
            let queue_start = std::time::Instant::now();
            let transfers = match TransferManager::open(core.clone()) {
                Ok(t) => t,
                Err(e) => exit_startup_gracefully(app, false, &format!("{} ({})", native_text("transfer_init"), e.code)),
            };
            let hub_start = std::time::Instant::now();
            let hub = match HubClient::new(core.clone(), HubConfig::from_env_or_default()) {
                Ok(h) => h,
                Err(e) => exit_startup_gracefully(app, false, &format!("{} ({})", native_text("hub_init"), e.code)),
            };
            {
                let hub_obs = hub.clone();
                transfers.set_observer(Arc::new(move |sample| {
                    hub_obs.record_transfer_sample(sample);
                }));
                let hub_flusher = hub.clone();
                tauri::async_runtime::spawn(async move {
                    hub_flusher
                        .run_telemetry_flusher_loop(env!("CARGO_PKG_VERSION"))
                        .await;
                });
            }
            if mark_session(&profile) {
                hub.record_event_rich("warn", "lifecycle", Some("PREVIOUS_EXIT_UNCLEAN"), "",
                    None, None, None, None);
            }
            let agent_start = std::time::Instant::now();
            let agent = AgentModule::new(core.clone(), transfers.clone());
            let features = FeatureSettings::new(core.clone(), agent.clone(), quark_core::diagnostics::Surface::Desktop);
            let init_ms = begun.elapsed().as_millis() as u64;
            hub.record_event_rich(if init_ms >= 4000 { "warn" } else { "info" },
                "startup", Some("NATIVE_INIT"), "", None, None, Some(init_ms), Some(json!({
                    "surface": "desktop",
                    "nativeInitMs": init_ms,
                    "runtimeInitMs": setup_started.duration_since(begun).as_millis() as u64,
                    "windowSetupMs": profile_start.duration_since(setup_started).as_millis() as u64,
                    "profileMs": core_start.duration_since(profile_start).as_millis() as u64,
                    "coreMs": queue_start.duration_since(core_start).as_millis() as u64,
                    "queueOpenMs": hub_start.duration_since(queue_start).as_millis() as u64,
                    "hubInitMs": agent_start.duration_since(hub_start).as_millis() as u64,
                    "agentInitMs": agent_start.elapsed().as_millis() as u64,
                })));
            let state = State {
                core,
                transfers: transfers.clone(),
                agent: agent.clone(),
                features: features.clone(),
                hub,
                hot_ui_confirmed: Arc::new(AtomicBool::new(false)),
                hot_ui_active: Arc::new(AtomicBool::new(false)),
                hot_ui_generation: Arc::new(AtomicU64::new(0)),
                shutting_down: Arc::new(AtomicBool::new(false)),
                login: Arc::new(WebLogin::default()),
                logging_out: Arc::new(AtomicBool::new(false)),
                account_control: Arc::new(tokio::sync::Mutex::new(())),
                last_unarchive: Arc::new(std::sync::Mutex::new(None)),
                profile_location: Arc::new(profile_location),
                managed_update_package: Arc::new(tokio::sync::Mutex::new(None)),
                #[cfg(target_os = "linux")]
                linux_runtime: linux_desktop::runtime_info(),
                _profile_lock: Arc::new(profile_lock),
            };
            let main_window = app
                .get_webview_window("main")
                .unwrap_or_else(|| exit_startup_gracefully(app, false, native_text("desktop_init")));
            let close_handle = app.handle().clone();
            main_window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    close_handle.exit(0);
                }
            });
            app.manage(state.clone());
            // L2: activate Ed25519+SHA-256 verified hot-UI bundle if staged & compatible, guarded by 8s watchdog.
            if std::env::var_os("QK_SMOKE_REPORT").is_none() {
                if let Some(hot_ver) =
                    quark_core::hot_ui::prepare_boot(&profile, env!("CARGO_PKG_VERSION"))
                {
                    state.hub.record_event(
                        "info",
                        "hot_ui",
                        Some("HOT_UI_BOOT"),
                        &format!("activating verified UI hotfix {hot_ver}"),
                    );
                    arm_hot_ui_watchdog(
                        app.handle().clone(),
                        main_window.clone(),
                        profile.clone(),
                        state.hot_ui_confirmed.clone(),
                        state.hot_ui_active.clone(),
                        state.hot_ui_generation.clone(),
                        state.hub.clone(),
                    );
                    let _ = main_window.navigate(hot_ui_entry_url());
                }
            }
            let init_settings = state.core.settings();
            if init_settings["floatingTransferBall"].as_bool() == Some(true) {
                sync_floating_window(app.handle(), "float-ball", true);
            }
            if quark_core::features::Feature::ArchiveFloat.enabled(&init_settings) {
                sync_floating_window(app.handle(), "float-unarchive", true);
            }
            tauri::async_runtime::spawn(async move {
                features.restore().await;
                let _ = agent.restore().await;
            });
            let hot_ui_active = state.hot_ui_active.clone();
            #[cfg(debug_assertions)]
            if std::env::var_os("QK_LOGIN_ON_START").is_some() {
                let login_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    if let Err(e) = login(login_handle.clone(), state).await {
                        let _ = login_handle.emit_to(
                            "main",
                            "qk:toast",
                            json!({"level":"error","message":e.message}),
                        );
                    }
                });
            }
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut last_rev = transfers.revision();
                let mut last_emit = tokio::time::Instant::now()
                    .checked_sub(Duration::from_secs(1))
                    .unwrap_or_else(tokio::time::Instant::now);
                loop {
                    let next_rev = transfers.wait_change(last_rev).await;
                    let elapsed = last_emit.elapsed();
                    if elapsed < Duration::from_millis(150) {
                        tokio::time::sleep(Duration::from_millis(150) - elapsed).await;
                    }
                    last_rev = transfers.revision().max(next_rev);
                    let _ = handle.emit_to("main", "qk:transfer-revision", last_rev);
                    if hot_ui_active.load(Ordering::SeqCst) {
                        // Previously signed UI bundles may still consume the legacy array.
                        let _ = handle.emit_to("main", "qk:transfer-update", transfers.snapshot());
                    }
                    if handle.get_webview_window("float-ball").is_some() {
                        let _ = handle.emit_to("float-ball", "qk:transfer-activity", transfers.activity());
                    }
                    last_emit = tokio::time::Instant::now();
                }
            });
            #[cfg(debug_assertions)]
            if std::env::var_os("QK_SMOKE_REPORT").is_some() {
                if let Some(w) = app.get_webview_window("main") {
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                        let source = std::env::var("QK_SMOKE_SOURCE").unwrap_or_default();
                        let desktop = std::env::var_os("QK_SMOKE_DESKTOP").is_some();
                        let _ = w.eval(format!(
                            "window.__qkSmokeRoot={}; window.__qkSmokeDesktop={desktop};\n{}",
                            json!(source),
                            include_str!("smoke.js")
                        ));
                    });
                }
            }
            Ok(())
        })
        .build(context);
    let app = match app {
        Ok(app) => app,
        Err(_) => {
            show_startup_notice(native_text("error_title"), native_text("desktop_init"), true);
            std::process::exit(1);
        }
    };
    app.run({
            let shutting_down = Arc::new(AtomicBool::new(false));
            let shutdown_done = Arc::new(AtomicBool::new(false));
            move |app, event| {
                if let tauri::RunEvent::Exit = event {
                    if let Some(st) = app.try_state::<State>() {
                        finish_session(&st.core.profile_dir());
                    }
                }
                if let tauri::RunEvent::ExitRequested { api, .. } = event {
                    // 清理未完成前持续拦截重复退出请求（例如连续 Cmd+Q / 关窗），防止绕过优雅关闭。
                    if !shutdown_done.load(Ordering::SeqCst) {
                        api.prevent_exit();
                        if !shutting_down.swap(true, Ordering::SeqCst) {
                            if let Some(st) = app.try_state::<State>() {
                                st.shutting_down.store(true, Ordering::SeqCst);
                            }
                            if let Some(main_win) = app.get_webview_window("main") {
                                let _ = main_win.hide();
                            }
                            sync_floating_window(app, "float-ball", false);
                            sync_floating_window(app, "float-unarchive", false);
                            let handle = app.clone();
                            let manager = app.state::<State>().transfers.clone();
                            let agent = app.state::<State>().agent.clone();
                            let features = app.state::<State>().features.clone();
                            let hub = app.state::<State>().hub.clone();
                            let done = shutdown_done.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(8),
                                    manager.pause_all(),
                                )
                                .await;
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(2),
                                    manager.flush_pending(),
                                )
                                .await;
                                if hub.is_opted_in() && hub.has_pending_telemetry() {
                                    let _ = tokio::time::timeout(
                                        Duration::from_secs(2),
                                        hub.flush_transfer_telemetry(env!("CARGO_PKG_VERSION")),
                                    )
                                    .await;
                                }
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(2),
                                    async { features.shutdown().await; agent.stop().await; },
                                )
                                .await;
                                done.store(true, Ordering::SeqCst);
                                handle.exit(0);
                            });
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{windows_explorer_exit_ok, windows_explorer_select_arg};

    #[test]
    fn qr_supersedes_web_and_a_stale_web_close_cannot_release_its_successor() {
        let slot = super::WebLogin::default();
        let old = slot.acquire().unwrap();
        assert_eq!(slot.acquire().err(), Some(old.generation));
        assert_eq!(slot.cancel(), old.generation);
        assert!(!slot.active() && !old.current());
        let next = slot.acquire().unwrap();
        drop(old);
        assert!(slot.active() && next.current());
        drop(next);
        assert!(!slot.active());
    }

    #[test]
    fn interrupted_desktop_session_is_recorded_only_until_clean_exit() {
        let root = tempfile::tempdir().unwrap();
        assert!(!super::mark_session(root.path()));
        assert!(super::mark_session(root.path()));
        super::finish_session(root.path());
        assert!(!super::mark_session(root.path()));
    }
    use std::path::Path;

    #[test]
    fn explorer_select_arg_handles_spaces_commas_trailing_slashes_roots_and_rejects_bad_chars() {
        let with_space_comma = Path::new(r"C:\Users\Alice Smith\Docs,2026\report 1.pdf");
        assert_eq!(
            windows_explorer_select_arg(with_space_comma).unwrap(),
            r#"/select,"C:\Users\Alice Smith\Docs,2026\report 1.pdf""#
        );
        // 尾随反斜杠应被剥离，避免触发 CommandLineToArgvW 引号转义
        assert_eq!(
            windows_explorer_select_arg(Path::new(r"C:\Users\")).unwrap(),
            r#"/select,"C:\Users""#
        );
        assert_eq!(
            windows_explorer_select_arg(Path::new(r"C:\Users\Alice Smith\\\")).unwrap(),
            r#"/select,"C:\Users\Alice Smith""#
        );
        // 盘符根目录不使用尾部裸 \"
        assert_eq!(
            windows_explorer_select_arg(Path::new(r"C:\")).unwrap(),
            r"/select,C:\"
        );
        // 拒绝内嵌引号、换行、回车与 NUL
        for bad in [
            r#"C:\Users\bad"name.txt"#,
            "C:\\Users\\bad\nname.txt",
            "C:\\Users\\bad\rname.txt",
            "C:\\Users\\bad\0name.txt",
        ] {
            assert!(
                windows_explorer_select_arg(Path::new(bad)).is_err(),
                "must reject {bad:?}"
            );
        }
        // Windows explorer.exe 退出码 0 与 1 均视为成功，其余失败
        assert!(windows_explorer_exit_ok(Some(0)));
        assert!(windows_explorer_exit_ok(Some(1)));
        assert!(!windows_explorer_exit_ok(Some(2)));
        assert!(!windows_explorer_exit_ok(None));
    }

    #[cfg(unix)]
    #[test]
    fn x01_stage_dir_is_0700_under_umask_022_and_report_update_ready_succeeds() {
        use std::os::unix::fs::PermissionsExt;
        struct UmaskGuard(libc::mode_t);
        impl Drop for UmaskGuard {
            fn drop(&mut self) {
                unsafe { libc::umask(self.0); }
            }
        }
        let prev = unsafe { libc::umask(0o022) };
        let _umask_guard = UmaskGuard(prev);
        let parent = tempfile::tempdir().unwrap();
        let stage = super::create_private_update_stage(parent.path()).unwrap();
        let mode = std::fs::metadata(stage.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "暂存目录在 umask 022 下仍必须是 0700");

        let prev_env = std::env::var_os("QDL_REPLACEMENT_STAGE");
        unsafe { std::env::set_var("QDL_REPLACEMENT_STAGE", stage.path()); }
        let ok = super::report_update_ready();
        match prev_env {
            Some(v) => unsafe { std::env::set_var("QDL_REPLACEMENT_STAGE", v); }
            None => unsafe { std::env::remove_var("QDL_REPLACEMENT_STAGE"); }
        }
        assert!(ok, "0700 暂存目录必须能写入 ready 标记");
        let pid_str = std::fs::read_to_string(stage.path().join("ready")).unwrap();
        assert_eq!(pid_str.trim(), std::process::id().to_string());
    }
}
