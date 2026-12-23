use futures_util::TryStreamExt;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited, StreamBody};
use hyper::header::HeaderValue;
use hyper::{
    body::{Bytes, Frame, Incoming},
    header,
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use quark_app::{agent::AgentModule, settings::FeatureSettings};
use quark_core::{
    hub::{HubClient, HubConfig},
    Core, Error,
};
use quark_transfer::TransferManager;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    convert::Infallible,
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const INDEX: &str = include_str!("../../../src/renderer/index.html");
const COOKIE: &str = "qdl_web";
type Body = UnsyncBoxBody<Bytes, io::Error>;
type Reply = Response<Body>;
type HostResult<T> = Result<T, Box<dyn std::error::Error>>;

struct State {
    core: Core,
    transfers: TransferManager,
    hub: HubClient,
    agent: Arc<AgentModule>,
    features: Arc<FeatureSettings>,
    key: String,
    session: String,
    uploads: PathBuf,
    events: Mutex<(u64, VecDeque<(u64, Value)>)>,
    account: tokio::sync::RwLock<()>,
    _lock: std::fs::File,
}

fn private_options() -> std::fs::OpenOptions {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

#[cfg(unix)]
fn enforce_dir_0700(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn enforce_dir_0700(_path: &Path) -> io::Result<()> {
    Ok(())
}

fn ensure_private_dir_all(base: &Path, parts: &[String]) -> quark_core::Result<PathBuf> {
    let mut cur = base.to_path_buf();
    for seg in parts {
        cur.push(seg);
        if let Ok(meta) = std::fs::symlink_metadata(&cur) {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(Error::new("FORBIDDEN", "上传目录包含无效路径或符号链接"));
            }
            enforce_dir_0700(&cur).map_err(|e| Error::new("LOCAL_IO", e.to_string()))?;
        } else {
            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&cur).map_err(|e| Error::new("LOCAL_IO", e.to_string()))?;
            enforce_dir_0700(&cur).map_err(|e| Error::new("LOCAL_IO", e.to_string()))?;
        }
    }
    Ok(cur)
}

fn read_or_create_key(path: &Path) -> HostResult<String> {
    use std::io::{Read, Write};
    match private_options().write(true).create_new(true).open(path) {
        Ok(mut file) => {
            let key = new_secret()?;
            writeln!(file, "{key}")?;
            Ok(key)
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            let mut open = std::fs::OpenOptions::new();
            open.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                open.custom_flags(libc::O_NOFOLLOW);
            }
            let mut file = open.open(path)?;
            let meta = file.metadata()?;
            if !meta.is_file() {
                return Err("访问密钥文件必须是普通文件".into());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if meta.permissions().mode() & 0o077 != 0 {
                    return Err("请将 Web 密钥文件权限设为 0600".into());
                }
            }
            let mut raw = String::new();
            file.read_to_string(&mut raw)?;
            let key = raw.trim().to_owned();
            if key.len() != 64 || !key.bytes().all(|c| c.is_ascii_hexdigit()) {
                return Err("访问密钥文件格式无效".into());
            }
            Ok(key)
        }
        Err(e) => Err(e.into()),
    }
}

fn new_secret() -> HostResult<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(hex::encode(bytes))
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

fn dir_newest_mtime(dir: &Path) -> Option<std::time::SystemTime> {
    let mut newest = std::fs::symlink_metadata(dir).ok()?.modified().ok();
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let child_time = if meta.is_dir() {
            dir_newest_mtime(&entry.path())
        } else {
            meta.modified().ok()
        };
        if let Some(t) = child_time {
            newest = Some(match newest {
                Some(cur) if cur >= t => cur,
                _ => t,
            });
        }
    }
    newest
}

fn cleanup_orphan_web_uploads_sync(
    uploads: &Path,
    referenced: &std::collections::HashSet<PathBuf>,
    min_age: Duration,
) {
    let Ok(entries) = std::fs::read_dir(uploads) else {
        return;
    };
    for entry in entries.flatten() {
        let batch_dir = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&batch_dir) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if uuid::Uuid::parse_str(&name).is_err() {
            continue;
        }
        if referenced.iter().any(|p| p.starts_with(&batch_dir)) {
            continue;
        }
        if !min_age.is_zero() {
            if let Some(newest) = dir_newest_mtime(&batch_dir) {
                if newest.elapsed().unwrap_or_default() < min_age {
                    continue;
                }
            }
        }
        let _ = std::fs::remove_dir_all(&batch_dir);
    }
}

#[tokio::main]
async fn main() -> HostResult<()> {
    let begun = std::time::Instant::now();
    let profile = std::env::var_os("QK_PROFILE_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_DATA_HOME").map(|p| PathBuf::from(p).join("quark-drive-lite-web"))
        })
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|p| PathBuf::from(p).join(".local/share/quark-drive-lite-web"))
        })
        .filter(|path| path.is_absolute())
        .ok_or("请通过 QK_PROFILE_DIR 指定绝对资料目录")?;
    let port = std::env::var("QDL_WEB_PORT").map_or(Ok(8787), |value| value.parse::<u16>())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        if let Ok(meta) = std::fs::symlink_metadata(&profile) {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("资料目录路径无效".into());
            }
        } else {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&profile)?;
        }
        enforce_dir_0700(&profile)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(&profile)?;
    let uploads = profile.join("web-uploads");
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        if let Ok(meta) = std::fs::symlink_metadata(&uploads) {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("上传暂存目录路径无效".into());
            }
        } else {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&uploads)?;
        }
        enforce_dir_0700(&uploads)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(&uploads)?;
    let lock = private_options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(profile.join("app.lock"))?;
    fs2::FileExt::try_lock_exclusive(&lock).map_err(|_| "资料目录正在使用")?;
    quark_core::diagnostics::install_panic_breadcrumb(profile.clone());
    let key_path = profile.join("web-access.key");
    let key = read_or_create_key(&key_path)?;
    let core = Core::open(&profile)?;
    let transfers = TransferManager::open(core.clone())?;
    let hub = HubClient::new_for_surface(
        core.clone(), HubConfig::from_env_or_default(), quark_core::diagnostics::Surface::Web,
    )?;
    let observer = hub.clone();
    transfers.set_observer(Arc::new(move |sample| {
        observer.record_transfer_sample(sample)
    }));
    tokio::spawn(hub.clone().run_telemetry_flusher_loop(VERSION));
    transfers.call("transfer.list", Value::Null).await?;
    {
        let uploads_gc = uploads.clone();
        let referenced = transfers.referenced_upload_paths();
        let _ = tokio::task::spawn_blocking(move || {
            cleanup_orphan_web_uploads_sync(&uploads_gc, &referenced, Duration::from_secs(0));
        })
        .await;
    }
    {
        let uploads_gc = uploads.clone();
        let transfers_gc = transfers.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30 * 60));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            interval.tick().await;
            loop {
                interval.tick().await;
                let dir = uploads_gc.clone();
                let referenced = transfers_gc.referenced_upload_paths();
                let _ = tokio::task::spawn_blocking(move || {
                    cleanup_orphan_web_uploads_sync(&dir, &referenced, Duration::from_secs(6 * 3600));
                })
                .await;
            }
        });
    }
    let agent = AgentModule::new(core.clone(), transfers.clone());
    let features = FeatureSettings::new(core.clone(), agent.clone(), quark_core::diagnostics::Surface::Web);
    features.restore().await;
    let _ = agent.restore().await;
    let state = Arc::new(State {
        core,
        transfers,
        hub,
        agent, features,
        key,
        session: new_secret()?,
        uploads,
        events: Mutex::new((0, VecDeque::new())),
        account: tokio::sync::RwLock::new(()),
        _lock: lock,
    });
    let socket = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let addr = socket.local_addr()?;
    let init_ms = begun.elapsed().as_millis() as u64;
    state.hub.record_event_rich(if init_ms >= 4000 { "warn" } else { "info" },
        "startup", Some("NATIVE_INIT"), "", None, None, Some(init_ms),
        Some(json!({"surface":"web","nativeInitMs":init_ms})));
    println!("Quark Drive Lite Web http://{addr}/");
    println!("访问密钥文件 {}", key_path.display());
    let stop = async {
        #[cfg(unix)]
        {
            if let Ok(mut terminate) =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            {
                tokio::select! { _ = tokio::signal::ctrl_c() => (), _ = terminate.recv() => () }
                return;
            }
        }
        let _ = tokio::signal::ctrl_c().await;
    };
    tokio::pin!(stop);
    loop {
        let (stream, _) =
            tokio::select! { _ = &mut stop => break, result = socket.accept() => result? };
        let state = state.clone();
        tokio::spawn(async move {
            let service = service_fn(move |request| {
                let state = state.clone();
                async move { Ok::<_, Infallible>(route(state, request).await) }
            });
            let _ = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(10))
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
    let _ = tokio::time::timeout(Duration::from_secs(8), state.transfers.pause_all()).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), state.transfers.flush_pending()).await;
    if state.hub.is_opted_in() && state.hub.has_pending_telemetry() {
        let _ = tokio::time::timeout(
            Duration::from_secs(2),
            state.hub.flush_transfer_telemetry(VERSION),
        )
        .await;
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), async { state.features.shutdown().await; state.agent.stop().await; }).await;
    Ok(())
}

fn response(status: StatusCode, content_type: &'static str, body: Body) -> Reply {
    Response::builder().status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        .body(body)
        .unwrap_or_else(|_| {
            let mut fallback = Response::new(bytes("内部错误"));
            *fallback.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
            fallback
        })
}

fn bytes(body: impl Into<Bytes>) -> Body {
    Full::new(body.into())
        .map_err(|e| match e {})
        .boxed_unsync()
}

fn reply(status: StatusCode, body: Value) -> Reply {
    response(
        status,
        "application/json; charset=utf-8",
        bytes(body.to_string()),
    )
}

fn failure(status: StatusCode, code: &str, message: &str) -> Reply {
    reply(
        status,
        json!({ "error": { "code": code, "message": message } }),
    )
}

async fn input(request: Request<Incoming>, max_bytes: usize) -> Result<Value, StatusCode> {
    let collected = Limited::new(request.into_body(), max_bytes)
        .collect()
        .await
        .map_err(|err| {
            if err.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
                StatusCode::PAYLOAD_TOO_LARGE
            } else {
                StatusCode::BAD_REQUEST
            }
        })?;
    serde_json::from_slice(&collected.to_bytes()).map_err(|_| StatusCode::BAD_REQUEST)
}

fn allowed_host(request: &Request<Incoming>) -> Option<String> {
    let host = request.headers().get(header::HOST)?.to_str().ok()?;
    let parsed = host.parse::<hyper::http::uri::Authority>().ok()?;
    if parsed.host() != "127.0.0.1" && parsed.host() != "localhost" {
        return None;
    }
    Some(format!("http://{host}"))
}

fn authorized(request: &Request<Incoming>, session: &str) -> bool {
    request
        .headers()
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(';').any(|part| {
                part.trim().split_once('=').is_some_and(|(name, token)| {
                    name == COOKIE && bool::from(token.as_bytes().ct_eq(session.as_bytes()))
                })
            })
        })
}

async fn route(state: Arc<State>, request: Request<Incoming>) -> Reply {
    let Some(origin) = allowed_host(&request) else {
        return failure(
            StatusCode::FORBIDDEN,
            "FORBIDDEN",
            "请使用服务器本地地址访问",
        );
    };
    let path = request.uri().path();
    let method = request.method();
    if method == Method::GET {
        let asset = match path {
            "/" | "/index.html" => return response(
                StatusCode::OK,
                "text/html; charset=utf-8",
                bytes(INDEX.lines()
                    .filter(|line| !line.starts_with("<meta http-equiv=\"Content-Security-Policy\""))
                    .collect::<Vec<_>>()
                    .join("\n")
                    .replace(
                    "<script src=\"tauri-bridge.js\"",
                    "<script src=\"web-bridge.js\" defer></script><script src=\"tauri-bridge.js\"",
                )),
            ),
            "/styles.css" => Some((
                "text/css; charset=utf-8",
                include_str!("../../../src/renderer/styles.css"),
            )),
            "/web-bridge.js" => Some((
                "text/javascript; charset=utf-8",
                include_str!("../../../src/renderer/web-bridge.js"),
            )),
            "/tauri-bridge.js" => Some((
                "text/javascript; charset=utf-8",
                include_str!("../../../src/renderer/tauri-bridge.js"),
            )),
            "/api.js" => Some((
                "text/javascript; charset=utf-8",
                include_str!("../../../src/renderer/api.js"),
            )),
            "/virtual-list.js" => Some((
                "text/javascript; charset=utf-8",
                include_str!("../../../src/renderer/virtual-list.js"),
            )),
            "/feature-ai.js" => Some(("text/javascript; charset=utf-8", include_str!("../../../src/renderer/feature-ai.js"))),
            "/feature-archive.js" => Some(("text/javascript; charset=utf-8", include_str!("../../../src/renderer/feature-archive.js"))),
            "/feature-author.js" => Some(("text/javascript; charset=utf-8", include_str!("../../../src/renderer/feature-author.js"))),
            "/feature-share.js" => Some(("text/javascript; charset=utf-8", include_str!("../../../src/renderer/feature-share.js"))),
            "/feature-preview.js" => Some(("text/javascript; charset=utf-8", include_str!("../../../src/renderer/feature-preview.js"))),
            "/feature-library.js" => Some(("text/javascript; charset=utf-8", include_str!("../../../src/renderer/feature-library.js"))),
            "/hls.light.min.js" => Some(("text/javascript; charset=utf-8", include_str!("../../../src/renderer/hls.light.min.js"))),
            "/app.js" => Some((
                "text/javascript; charset=utf-8",
                include_str!("../../../src/renderer/app.js"),
            )),
            _ => None,
        };
        if let Some((kind, contents)) = asset {
            return response(StatusCode::OK, kind, bytes(contents));
        }
    }
    if method == Method::POST
        && request
            .headers()
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            != Some(&origin)
    {
        return failure(StatusCode::FORBIDDEN, "FORBIDDEN", "仅接受同源请求");
    }
    if method == Method::POST && path == "/api/access" {
        let key = input(request, 64 * 1024)
            .await
            .ok()
            .and_then(|v| v["key"].as_str().map(ToOwned::to_owned));
        if !key.is_some_and(|key| bool::from(key.as_bytes().ct_eq(state.key.as_bytes()))) {
            return failure(StatusCode::UNAUTHORIZED, "WEB_ACCESS", "访问密钥无效");
        }
        let mut reply = reply(StatusCode::OK, json!({"ok":true}));
        reply.headers_mut().insert(
            header::SET_COOKIE,
            format!(
                "{COOKIE}={}; Path=/api; HttpOnly; SameSite=Strict",
                state.session
            )
            .parse()
            .unwrap_or_else(|_| HeaderValue::from_static(""))
        );
        return reply;
    }
    if !authorized(&request, &state.session) {
        return failure(
            StatusCode::UNAUTHORIZED,
            "WEB_ACCESS",
            "请输入 Web 访问密钥",
        );
    }
    if method == Method::GET || method == Method::HEAD {
        if let Some(id) = path.strip_prefix("/api/preview/") {
            let range = request.headers().get(header::RANGE).and_then(|h| h.to_str().ok());
            let part = state.core.preview_part(id, range, method == Method::HEAD).await;
            let mut reply = response(StatusCode::from_u16(part.status).unwrap_or(StatusCode::BAD_REQUEST),part.mime,bytes(part.bytes));
            let headers = reply.headers_mut();
            if part.accept_ranges {
                headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
            }
            headers.insert(header::CONTENT_LENGTH, part.length.into());
            if let Some(v)=part.content_range.and_then(|r|r.parse().ok()) { headers.insert(header::CONTENT_RANGE,v); }
            return reply;
        }
    }
    match (method, path) {
        (&Method::POST, "/api/rpc") => {
            let body = match input(request, 4 * 1024 * 1024).await {
                Ok(v) => v,
                Err(StatusCode::PAYLOAD_TOO_LARGE) => {
                    return failure(StatusCode::PAYLOAD_TOO_LARGE, "PAYLOAD_TOO_LARGE", "请求体超出上限");
                }
                Err(_) => return failure(StatusCode::BAD_REQUEST, "INVALID_ARG", "请求格式无效"),
            };
            let method = body["method"].as_str().unwrap_or("");
            match state.clone().call(method, body["params"].clone()).await {
                Ok(result) => reply(StatusCode::OK, json!({ "result": result })),
                Err(error) => reply(StatusCode::OK, json!({ "error": error })),
            }
        }
        (&Method::POST, "/api/upload") => match upload(&state, request).await {
            Ok((path, root_dir)) => reply(
                StatusCode::OK,
                if let Some(root_dir) = root_dir {
                    json!({ "path": path, "rootDir": root_dir })
                } else {
                    json!({ "path": path })
                },
            ),
            Err(error) => reply(StatusCode::BAD_REQUEST, json!({"error":error})),
        },
        (&Method::POST, "/api/upload/mkdir") => match upload_mkdir(&state, request).await {
            Ok((path, root_dir)) => reply(StatusCode::OK, json!({ "path": path, "rootDir": root_dir })),
            Err(error) => reply(StatusCode::BAD_REQUEST, json!({ "error": error })),
        },
        (&Method::POST, "/api/upload/abort") => {
            let Ok(body) = input(request, 64 * 1024).await else {
                return failure(StatusCode::BAD_REQUEST, "INVALID_ARG", "请求格式无效");
            };
            let Some(batch_id) = body["batchId"]
                .as_str()
                .map(str::trim)
                .filter(|s| uuid::Uuid::parse_str(s).is_ok())
            else {
                return failure(StatusCode::BAD_REQUEST, "INVALID_ARG", "上传批次标识无效");
            };
            let _guard = state.account.write().await;
            let batch_dir = state.uploads.join(batch_id);
            let mut removed = false;
            if tokio::fs::symlink_metadata(&batch_dir)
                .await
                .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.is_dir())
            {
                let referenced = state.transfers.referenced_upload_paths();
                if !referenced.iter().any(|p| p.starts_with(&batch_dir)) {
                    removed = tokio::fs::remove_dir_all(&batch_dir).await.is_ok();
                }
            }
            reply(StatusCode::OK, json!({ "ok": true, "removed": removed }))
        }
        (&Method::GET, "/api/events") => {
            let query = request.uri().query().unwrap_or("");
            let is_init = query.split('&').any(|part| part == "init=1");
            let after_opt = query.split('&').find_map(|part| part.strip_prefix("after="))
                .and_then(|value| value.parse::<u64>().ok());
            let mut result = {
                let events = state.events.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                let chat = if is_init || after_opt.is_none() {
                    Vec::new()
                } else {
                    let after = after_opt.unwrap_or(0);
                    events.1.iter().filter(|(index, _)| *index > after)
                        .map(|(_, event)| event.clone())
                        .collect::<Vec<_>>()
                };
                json!({
                    "after": events.0,
                    "chat": chat,
                })
            };
            result["sessionGeneration"] = json!(state.core.session_generation());
            result["featureRevision"] = json!(state.core.feature_revision());
            if query.split('&').any(|part| part == "transfers=revision") {
                result["transferRevision"] = json!(state.transfers.revision());
            } else {
                result["transfers"] = state.transfers.snapshot();
            }
            reply(StatusCode::OK, result)
        }
        (&Method::GET | &Method::HEAD, "/api/file")
            if request
                .headers()
                .get("sec-fetch-site")
                .is_none_or(|value| value == "same-origin") =>
        {
            download(&state, request.uri().query().unwrap_or(""), *method == Method::HEAD).await
        }
        _ => failure(StatusCode::NOT_FOUND, "NOT_FOUND", "没有这个页面"),
    }
}

impl State {
    fn clear_chat_events(&self) {
        let mut events = self.events.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        events.1.clear();
    }

    async fn call(self: Arc<Self>, method: &str, params: Value) -> quark_core::Result<Value> {
        let started = std::time::Instant::now();
        let background = params["background"] == true;
        let result = self.clone().call_inner(method, params).await;
        quark_core::diagnostics::record_rpc(&self.hub, method, background, started.elapsed(), &result);
        result
    }

    async fn call_inner(self: Arc<Self>, method: &str, params: Value) -> quark_core::Result<Value> {
        match method {
            "app.info" => Ok(json!({
                "version": VERSION, "runtime": "Web + Rust", "platform": std::env::consts::OS,
                "arch": std::env::consts::ARCH, "engineKind": self.transfers.engine_kind(),
            })),
            "app.profileInfo" => {
                let active = self.core.profile_dir();
                let default_dir = std::env::var_os("XDG_DATA_HOME")
                    .map(|p| PathBuf::from(p).join("quark-drive-lite-web"))
                    .or_else(|| {
                        std::env::var_os("HOME")
                            .map(|p| PathBuf::from(p).join(".local/share/quark-drive-lite-web"))
                    })
                    .unwrap_or_else(|| active.clone());
                Ok(json!({
                    "active": active,
                    "default": default_dir,
                    "path": active,
                    "managed": false,
                    "pending": Value::Null,
                    "warning": Value::Null,
                }))
            }
            "auth.qrPoll" => {
                let before = self.core.session_generation();
                let result = self.core.call(method, params).await?;
                if result["state"].as_str() == Some("ok") {
                    let _guard = self.account.write().await;
                    // Logout or another login can finish while this poll waits.
                    self.core.ensure_session(before.wrapping_add(1))?;
                    let _ = self.transfers.pause_all().await;
                    self.agent.reset_for_account_change().await;
                    self.clear_chat_events();
                    self.transfers.notify_change();
                }
                Ok(result)
            }
            "auth.login" | "auth.logout" => {
                if method == "auth.logout" {
                    let _guard = self.account.write().await;
                    self.transfers.pause_all().await?;
                    let result = self.core.call(method, params).await?;
                    self.agent.reset_for_account_change().await;
                    self.clear_chat_events();
                    self.transfers.notify_change();
                    return Ok(result);
                }
                let raw = params["cookie"].as_str().unwrap_or("").trim();
                let cookies = if raw.starts_with('[') {
                    serde_json::from_str(raw)
                        .map_err(|_| Error::new("INVALID_ARG", "无法读取 Cookie JSON 数组"))?
                } else {
                    Value::Array(raw.split(';').filter_map(|pair| {
                        let (name, value) = pair.trim().split_once('=')?;
                        Some(json!({"name": name, "value": value, "domain":"drive-pc.quark.cn", "path":"/", "secure":true}))
                    }).collect())
                };
                // Verify before pausing the queue. A rejected manual login must
                // not interrupt uploads or block other tabs during network I/O.
                let generation = self.core.session_generation();
                let candidate = self.core.verify_login(cookies).await?;
                let _guard = self.account.write().await;
                self.core.ensure_session(generation)?;
                let paused_ids = self.transfers.pause_all_returning_ids().await?;
                if let Err(e) = self.core.commit_login(candidate) {
                    if self.core.ensure_session(generation).is_ok() {
                        let _ = self.transfers.resume_ids(&paused_ids).await;
                    }
                    self.transfers.notify_change();
                    return Err(e);
                }
                self.agent.reset_for_account_change().await;
                self.clear_chat_events();
                self.transfers.notify_change();
                self.core.call("auth.status", Value::Null).await
            }
            "settings.set" | "features.applyPreset" => {
                let saved = self.features.apply(method, params).await?;
                self.transfers.notify_scheduler();
                if saved["aiBetaEnabled"] != true { self.clear_chat_events(); }
                Ok(saved)
            }
            "transfer.upload"
            | "transfer.download"
            | "transfer.resume"
            | "transfer.retry"
            | "transfer.resumeAll"
            | "transfer.retryFailed" => {
                let _guard = self.account.read().await;
                quark_app::transfer_call(&self.core, &self.transfers, method, params).await
            }
            "transfer.list" | "transfer.sync" | "transfer.activity" | "transfer.pause" | "transfer.pauseAll" | "transfer.cancel" => {
                quark_app::transfer_call(&self.core, &self.transfers, method, params).await
            }
            "transfer.clear" | "transfer.remove" => {
                let _guard = self.account.write().await;
                let mut result = self.transfers.remove_records(&params, method == "transfer.remove").await?;
                for source in std::mem::take(&mut result.unreferenced_uploads) {
                    let path = Path::new(&source);
                    let Ok(rel) = path.strip_prefix(&self.uploads) else {
                        continue;
                    };
                    let mut comps = rel.components();
                    let Some(std::path::Component::Normal(batch_os)) = comps.next() else {
                        continue;
                    };
                    let Some(batch_name) = batch_os.to_str() else {
                        continue;
                    };
                    if uuid::Uuid::parse_str(batch_name).is_err() || comps.clone().next().is_none() {
                        continue;
                    }
                    if !comps.all(|c| matches!(c, std::path::Component::Normal(_))) {
                        continue;
                    }
                    let batch_dir = self.uploads.join(batch_name);
                    if !tokio::fs::symlink_metadata(&batch_dir)
                        .await
                        .is_ok_and(|meta| meta.is_dir())
                    {
                        continue;
                    }
                    match tokio::fs::remove_file(path).await {
                        Ok(()) => {
                            let mut cur = path.parent();
                            while let Some(dir) = cur {
                                if !dir.starts_with(&batch_dir) {
                                    break;
                                }
                                if tokio::fs::remove_dir(dir).await.is_err() {
                                    break;
                                }
                                if dir == batch_dir {
                                    break;
                                }
                                cur = dir.parent();
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                        Err(_) => result.cleanup_failed += 1,
                    }
                }
                Ok(if method == "transfer.remove" { result.report() } else { Value::Null })
            }
            "hub.config" => Ok(self.hub.config_info(VERSION)),
            "hub.setOptIn" => self
                .hub
                .set_opt_in(
                    params["optIn"].as_bool().unwrap_or(false),
                    params["includeTelemetry"] == true,
                    VERSION,
                ),
            "hub.checkUpdate" => {
                let mut result = self.hub.check_update(VERSION).await?;
                result["recommendedAsset"] = Value::Null;
                result["recommendedAssetKey"] = Value::Null;
                result["hasUiHotfix"] = Value::Bool(false); // The Web UI is embedded in the server binary.
                Ok(result)
            }
            "hub.uiReady" => Ok(json!({"ok":true, "tuning":self.core.tuning().to_value()})),
            "hub.sendTelemetry" => self.hub.send_telemetry(VERSION, params).await,
            "hub.submitFeedback" => {
                let mut payload = params;
                if payload["includeLogs"].as_bool() == Some(true) {
                    if let Some(obj) = payload.as_object_mut() {
                        let active = collect_active_transfer_hints(&self.transfers);
                        if !active.is_empty() {
                            obj.insert("activeTransfers".into(), Value::Array(active));
                        }
                    }
                }
                self.hub.submit_feedback(VERSION, payload).await
            }
            "hub.listFeedback" => self.hub.list_feedback_paged(params).await,
            "hub.replyFeedback" => self.hub.reply_feedback(params).await,
            "hub.logPreview" => {
                let active = collect_active_transfer_hints(&self.transfers);
                let slice = (!active.is_empty()).then_some(active.as_slice());
                Ok(json!({ "logs": self.hub.feedback_log_preview(slice), "calls": self.hub.call_summary() }))
            }
            "hub.recordEvent" => {
                quark_core::diagnostics::record_renderer_event(&self.hub, &params);
                Ok(json!({"ok":true}))
            }
            _ if method.starts_with("agent.") || method.starts_with("chat.") => {
                if method == "agent.enable" && self.core.settings()["aiBetaEnabled"].as_bool() != Some(true) {
                    return Err(Error::new("FORBIDDEN", "请先在设置中开启「AI 实验室（Beta）」"));
                }
                let state = self.clone();
                let record = Arc::new(move |event| {
                    let mut events = state.events.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                    events.0 += 1;
                    let index = events.0;
                    events.1.push_back((index, event));
                    if events.1.len() > 256 {
                        events.1.pop_front();
                    }
                });
                let out = self.agent.call(method, params, Some(record)).await?;
                if method == "chat.clear" {
                    self.clear_chat_events();
                }
                Ok(out)
            }
            _ if matches!(
                method,
                "preview.open" | "preview.close" | "auth.status"
                    | "auth.verify"
                    | "auth.quota"
                    | "auth.getUserInfo"
                    | "auth.qrStart"
                    | "auth.qrCancel"
                    | "auth.keepalive"
                    | "coupon.check"
                    | "coupon.consume"
                    | "settings.get"
            ) || method.starts_with("fs.")
                || method.starts_with("archive.")
                || method.starts_with("recycle.")
                || method.starts_with("share.") =>
            {
                let _guard = self.account.read().await;
                let res = self.core.call(method, params).await?;
                if method == "coupon.consume" && res["effective"] == true {
                    let ratio = res["accelRatio"].as_f64().filter(|r| *r > 0.0).unwrap_or(2.0);
                    self.transfers.mark_active_downloads_coupon(res["taskId"].as_str(), ratio);
                }
                Ok(res)
            }
            _ => Err(Error::new("UNAVAILABLE", "这个操作需要桌面客户端")),
        }
    }
}

fn valid_upload_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\'))
}

async fn upload(
    state: &State,
    request: Request<Incoming>,
) -> quark_core::Result<(PathBuf, Option<PathBuf>)> {
    let error = |e: io::Error| Error::new("LOCAL_IO", e.to_string());
    let batch_id = match request.headers().get("x-qdl-batch") {
        Some(raw) => {
            let text = raw
                .to_str()
                .ok()
                .map(str::trim)
                .filter(|s| uuid::Uuid::parse_str(s).is_ok())
                .ok_or_else(|| Error::new("INVALID_ARG", "上传批次标识无效"))?;
            text.to_owned()
        }
        None => uuid::Uuid::new_v4().to_string(),
    };
    let rel_segments: Option<Vec<String>> = match request.headers().get("x-qdl-relpath") {
        Some(raw) => {
            let decoded = raw
                .to_str()
                .ok()
                .and_then(|v| percent_encoding::percent_decode_str(v).decode_utf8().ok())
                .ok_or_else(|| Error::new("INVALID_ARG", "相对路径无效"))?;
            if decoded.contains('\\') || decoded.starts_with('/') || decoded.ends_with('/') {
                return Err(Error::new("INVALID_ARG", "相对路径无效"));
            }
            let parts: Vec<String> = decoded.split('/').map(|s| s.to_owned()).collect();
            if parts.len() < 2
                || parts.len() > 64
                || parts.iter().any(|part| !valid_upload_segment(part))
            {
                return Err(Error::new("INVALID_ARG", "相对路径无效"));
            }
            Some(parts)
        }
        None => None,
    };
    let fallback_name = request
        .headers()
        .get("x-qdl-filename")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| percent_encoding::percent_decode_str(v).decode_utf8().ok())
        .map(|v| v.into_owned())
        .filter(|v| valid_upload_segment(v));
    if rel_segments.is_none() && fallback_name.is_none() {
        return Err(Error::new("INVALID_ARG", "文件名无效"));
    }
    if state.core.account_key().is_none() {
        return Err(Error::new("NEED_LOGIN", "请先登录夸克"));
    }
    let dir = ensure_private_dir_all(&state.uploads, std::slice::from_ref(&batch_id))?;
    let (path, root_dir) = if let Some(parts) = rel_segments {
        let root_dir = dir.join(&parts[0]);
        let target = ensure_private_dir_all(&dir, &parts[..parts.len() - 1])?;
        (target.join(&parts[parts.len() - 1]), Some(root_dir))
    } else {
        (
            dir.join(fallback_name.as_deref().expect("checked above")),
            None,
        )
    };
    let result = async {
        let output = private_options()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(error)?;
        let mut output = tokio::fs::File::from_std(output);
        let mut upload = request.into_body();
        while let Some(frame) = upload.frame().await {
            let frame = frame.map_err(|_| Error::new("NETWORK", "浏览器上传已中断"))?;
            if let Ok(data) = frame.into_data() {
                output.write_all(&data).await.map_err(error)?;
            }
        }
        output.flush().await.map_err(error)
    }
    .await;
    if let Err(e) = result {
        let _ = tokio::fs::remove_file(&path).await;
        let mut cur = path.parent();
        while let Some(parent) = cur {
            if !parent.starts_with(&dir) || tokio::fs::remove_dir(parent).await.is_err() {
                break;
            }
            if parent == dir {
                break;
            }
            cur = parent.parent();
        }
        return Err(e);
    }
    Ok((path, root_dir))
}

async fn upload_mkdir(state: &State, request: Request<Incoming>) -> quark_core::Result<(PathBuf, PathBuf)> {
    let batch_id = match request.headers().get("x-qdl-batch") {
        Some(raw) => raw
            .to_str()
            .ok()
            .map(str::trim)
            .filter(|s| uuid::Uuid::parse_str(s).is_ok())
            .ok_or_else(|| Error::new("INVALID_ARG", "上传批次标识无效"))?
            .to_owned(),
        None => return Err(Error::new("INVALID_ARG", "缺少上传批次标识")),
    };
    let rel = request
        .headers()
        .get("x-qdl-relpath")
        .and_then(|raw| raw.to_str().ok())
        .and_then(|v| percent_encoding::percent_decode_str(v).decode_utf8().ok())
        .ok_or_else(|| Error::new("INVALID_ARG", "目录相对路径无效"))?;
    let trimmed = rel.trim_end_matches('/');
    if trimmed.is_empty() || trimmed.contains('\\') || trimmed.starts_with('/') {
        return Err(Error::new("INVALID_ARG", "目录相对路径无效"));
    }
    let parts: Vec<String> = trimmed.split('/').map(|s| s.to_owned()).collect();
    if parts.is_empty() || parts.len() > 64 || parts.iter().any(|p| !valid_upload_segment(p)) {
        return Err(Error::new("INVALID_ARG", "目录相对路径无效"));
    }
    if state.core.account_key().is_none() {
        return Err(Error::new("NEED_LOGIN", "请先登录夸克"));
    }
    let batch_dir = ensure_private_dir_all(&state.uploads, std::slice::from_ref(&batch_id))?;
    let root_dir = batch_dir.join(&parts[0]);
    let target = ensure_private_dir_all(&batch_dir, &parts)?;
    Ok((target, root_dir))
}

async fn download(state: &State, query: &str, head_only: bool) -> Reply {
    let not_found = || failure(StatusCode::NOT_FOUND, "NOT_FOUND", "下载文件不可用");
    let Some(id) = query
        .strip_prefix("task=")
        .filter(|v| uuid::Uuid::parse_str(v).is_ok())
    else {
        return not_found();
    };
    let path = match state.transfers.completed_download_path(id) {
        Ok(p) => p,
        Err(_) => {
            if let Ok(task) = state.transfers.task_status(id) {
                if task["kind"] == "download" && task["status"] == "done" && task["accountMatch"] == false {
                    return failure(
                        StatusCode::FORBIDDEN,
                        "ACCOUNT_MISMATCH",
                        "该文件属于之前的登录会话，无法在当前会话导出",
                    );
                }
            }
            return not_found();
        }
    };
    let mut open = tokio::fs::OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let Ok(file) = open.open(&path).await else {
        return not_found();
    };
    let Ok(meta) = file.metadata().await else {
        return not_found();
    };
    if !meta.is_file() {
        return not_found();
    }
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("download");
    let name = percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC);
    let body = if head_only {
        drop(file);
        bytes(Vec::new())
    } else {
        StreamBody::new(ReaderStream::new(file).map_ok(Frame::data)).boxed_unsync()
    };
    let mut response = response(StatusCode::OK, "application/octet-stream", body);
    response
        .headers_mut()
        .insert(header::CONTENT_LENGTH, meta.len().into());
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        // A crafted file name can make the header value invalid; fall back to a plain
        // ASCII attachment disposition instead of panicking the response path.
        format!("attachment; filename*=UTF-8''{name}")
            .parse()
            .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("qdl-web-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn test_state(dir: &Path) -> Arc<State> {
        let core = Core::open_no_proxy(dir).unwrap();
        let transfers = TransferManager::open(core.clone()).unwrap();
        #[allow(clippy::default_constructed_unit_structs)]
        let hub = HubClient::new(core.clone(), HubConfig::from_env_or_default()).unwrap();
        let agent = AgentModule::new(core.clone(), transfers.clone());
        let features = FeatureSettings::new(core.clone(), agent.clone(), quark_core::diagnostics::Surface::Web);
        let lock_path = dir.join("test.lock");
        let lock = std::fs::File::create(lock_path).unwrap();
        Arc::new(State {
            core,
            transfers,
            hub,
            agent, features,
            key: "0".repeat(64),
            session: "1".repeat(64),
            uploads: dir.join("uploads"),
            events: Mutex::new((0, VecDeque::new())),
            account: tokio::sync::RwLock::new(()),
            _lock: lock,
        })
    }

    #[tokio::test]
    async fn web_rpc_exposes_dec13_settings_defaults() {
        let dir = TempDir::new();
        let state = test_state(dir.path());
        let s = state.call("settings.get", Value::Null).await.unwrap();
        assert_eq!(s["downloadChannel"], "standard");
        assert_eq!(s["uploadConcurrency"], 3);
        assert_eq!(s["uploadPartConcurrency"], 4);
    }

    #[tokio::test]
    async fn web_rpc_keepalive_reports_not_refreshed_when_logged_out() {
        let dir = TempDir::new();
        let state = test_state(dir.path());
        let out = state.call("auth.keepalive", Value::Null).await.unwrap();
        assert_eq!(out["ok"], false);
        assert_eq!(out["refreshed"], false);
    }

    #[tokio::test]
    async fn web_rpc_qr_poll_rejects_missing_token() {
        let dir = TempDir::new();
        let state = test_state(dir.path());
        let err = state.call("auth.qrPoll", json!({})).await.unwrap_err();
        assert_eq!(err.code, "INVALID_ARG");
    }

    #[tokio::test]
    async fn web_profile_info_ai_lifecycle_and_error_hints_work() {
        let dir = TempDir::new();
        let state = test_state(dir.path());
        let info = state.clone().call("app.profileInfo", Value::Null).await.unwrap();
        assert_eq!(info["active"], dir.path().to_string_lossy().as_ref());
        assert_eq!(info["path"], dir.path().to_string_lossy().as_ref());
        assert_eq!(info["managed"], false);

        let blocked = state.clone().call("agent.enable", Value::Null).await.unwrap_err();
        assert_eq!(blocked.code, "FORBIDDEN");
        let inactive = state.clone().call("chat.send", json!({"text":"hi"})).await.unwrap_err();
        assert_eq!(inactive.code,"FEATURE_DISABLED");
        state.clone().call("settings.set", json!({"aiBetaEnabled": true})).await.unwrap();

        let err = state
            .clone()
            .call("chat.send", json!({ "text": "hi" }))
            .await
            .unwrap_err();
        assert!(err.message.contains("提示："), "S11: Web 端不得丢失 hint: {}", err.message);

        let orphan = state.uploads.join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&orphan).unwrap();
        std::fs::write(orphan.join("stale.bin"), b"123").unwrap();
        cleanup_orphan_web_uploads_sync(
            &state.uploads,
            &state.transfers.referenced_upload_paths(),
            Duration::from_secs(0),
        );
        assert!(!orphan.exists());
    }
}
