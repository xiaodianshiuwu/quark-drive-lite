//! Desktop-independent Quark API, encrypted session and settings.
pub mod diagnostics;
pub mod features;
pub mod preview;
mod library;
mod files;
pub mod hot_ui;
pub mod hub;
pub mod qr;
mod session;
mod share;
mod store;
pub mod tuning;

use features::{Activity, Feature};
use reqwest::{header, redirect::Policy, Client, Method, Url};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    fmt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

pub const API_ORIGIN: &str = "https://drive-pc.quark.cn";
pub const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36 QuarkPC/4.1.5.397 quark-cloud-drive/2.5.40 Channel/pckk_other_ch";
/// `pan.quark.cn/account/info?st=...&lw=scan` silently skips CAS ticket exchange and returns
/// `{"success":true,"data":null}` with only `ctoken` when `User-Agent` contains `QuarkPC/` /
/// `quark-cloud-drive/`; web QR login steps must therefore identify as a standard desktop Chrome.
const QR_WEB_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
pub const UC_PARAMS: &str = "dsdnfrpfbivesscpgimibtbmnijblauputogpintnwktprchmt";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Error {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub biz_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub io_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_errno: Option<i32>,
}
impl Error {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            biz_code: None,
            http_status: None,
            io_kind: None,
            os_errno: None,
        }
    }
    pub fn with_io_kind(mut self, kind: impl Into<String>) -> Self {
        self.io_kind = Some(kind.into());
        self
    }
    pub fn with_os_errno(mut self, errno: i32) -> Self {
        self.os_errno = Some(errno);
        self
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for Error {}
pub type Result<T> = std::result::Result<T, Error>;

fn fresh_binding() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Decides whether a free-tier download is large enough to justify offering a 30s speed coupon.
pub fn worth_consuming_coupon(size_bytes: u64, member_tier: &str) -> bool {
    member_tier == "NORMAL" && size_bytes >= 50 * 1024 * 1024
}

/// Lightweight background scheduler that refreshes session cookies before critical expiry.
pub struct KeepaliveScheduler {
    last_attempt_ms: std::sync::atomic::AtomicI64,
    last_success_ms: std::sync::atomic::AtomicI64,
    last_refreshed_ms: std::sync::atomic::AtomicI64,
}

impl Default for KeepaliveScheduler {
    fn default() -> Self {
        Self::new()
    }
}

impl KeepaliveScheduler {
    const NORMAL_INTERVAL_MS: i64 = 4 * 60 * 60 * 1000;
    const EXPIRY_LEAD_MS: i64 = 24 * 60 * 60 * 1000;
    const RETRY_COOLDOWN_MS: i64 = 5 * 60 * 1000;
    const UNREFRESHED_COOLDOWN_MS: i64 = 30 * 60 * 1000;

    pub fn new() -> Self {
        Self {
            last_attempt_ms: std::sync::atomic::AtomicI64::new(0),
            last_success_ms: std::sync::atomic::AtomicI64::new(0),
            last_refreshed_ms: std::sync::atomic::AtomicI64::new(0),
        }
    }

    pub fn should_run(&self, now_ms: i64, earliest_expiry_ms: Option<i64>) -> bool {
        use std::sync::atomic::Ordering;
        let last_attempt = self.last_attempt_ms.load(Ordering::Relaxed);
        if last_attempt > 0 && now_ms.saturating_sub(last_attempt) < Self::RETRY_COOLDOWN_MS {
            return false;
        }
        if let Some(exp) = earliest_expiry_ms {
            if exp.saturating_sub(now_ms) <= Self::EXPIRY_LEAD_MS {
                let last_ok = self.last_success_ms.load(Ordering::Relaxed);
                let last_refreshed = self.last_refreshed_ms.load(Ordering::Relaxed);
                if last_ok > 0
                    && last_refreshed < last_ok
                    && now_ms.saturating_sub(last_ok) < Self::UNREFRESHED_COOLDOWN_MS
                {
                    return false;
                }
                return true;
            }
        }
        let last_ok = self.last_success_ms.load(Ordering::Relaxed);
        last_ok == 0 || now_ms.saturating_sub(last_ok) >= Self::NORMAL_INTERVAL_MS
    }

    pub async fn tick(&self, core: &Core) -> Option<Result<Value>> {
        use std::sync::atomic::Ordering;
        core.account_key()?;
        let now = session::now_ms();
        let earliest = core.earliest_critical_cookie_expiry_ms();
        if !self.should_run(now, earliest) {
            return None;
        }
        self.last_attempt_ms.store(now, Ordering::Relaxed);
        let res = core.flush_session_keepalive().await;
        if let Ok(ref v) = res {
            if v["ok"] == true {
                let done_at = session::now_ms();
                self.last_success_ms.store(done_at, Ordering::Relaxed);
                if v["refreshed"] == true {
                    self.last_refreshed_ms.store(done_at, Ordering::Relaxed);
                }
            }
        }
        Some(res)
    }
}

/// Lightweight background scheduler state fields follow in KeepaliveScheduler struct above.
struct QrFlowState {
    flow_id: u64,
    token: String,
    created_at: std::time::Instant,
    jar: Value,
    service_ticket: Option<String>,
    unknown_status_count: u8,
}

impl Drop for QrFlowState {
    fn drop(&mut self) {
        if let Some(ref mut st) = self.service_ticket {
            // SAFETY: String buffer is valid writable memory of len bytes.
            unsafe {
                for b in st.as_bytes_mut() {
                    std::ptr::write_volatile(b, 0);
                }
            }
            st.clear();
        }
    }
}

#[derive(Clone)]
struct ActiveCoupon {
    accel_ratio: f64,
    expires_at_ms: i64,
    task_id: Option<String>,
}

/// One verified browser login. Never serialized or exposed to the renderer.
pub struct VerifiedLogin {
    generation: u64,
    cookies: Value,
    /// From the authenticated server response only. Empty means unconfirmed.
    uid: String,
}

#[derive(Clone)]
pub struct Core {
    inner: Arc<Inner>,
}
struct Inner {
    profile: PathBuf,
    client: Client,
    no_proxy: bool,
    state: Mutex<State>,
}
type MemberRequest = tokio::sync::OnceCell<Result<Value>>;

struct State {
    store: store::LocalStore,
    document: Value,
    session_generation: u64,
    member_requests: [Weak<MemberRequest>; 2],
    tuning: tuning::TuningProfile,
    next_qr_flow_id: u64,
    active_qr: Option<QrFlowState>,
    active_coupon: Option<ActiveCoupon>,
    previews: Vec<Arc<preview::Grant>>,
    feature_uses: [Weak<Activity>; Feature::ALL.len()],
}

impl Core {
    pub fn open(profile: impl AsRef<Path>) -> Result<Self> {
        Self::open_inner(profile, false)
    }
    /// Open Core with an HTTP client that bypasses environment/system proxies (for loopback tests).
    pub fn open_no_proxy(profile: impl AsRef<Path>) -> Result<Self> {
        Self::open_inner(profile, true)
    }
    fn open_inner(profile: impl AsRef<Path>, no_proxy: bool) -> Result<Self> {
        let profile = profile.as_ref().to_owned();
        let (store, mut document) = store::LocalStore::open(&profile)?;
        if document.as_object().is_some_and(|doc| doc.is_empty()) {
            document["settings"] = features::fresh_settings();
        }
        if session::retire_legacy_auth(&mut document) {
            store.write(&document)?;
        }
        let tuning = tuning::TuningProfile::load_from_dir(&profile);
        let mut builder = Client::builder()
            .user_agent(USER_AGENT)
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .retry(reqwest::retry::never())
            .tcp_nodelay(true)
            .tcp_keepalive(Duration::from_secs(30))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(128);
        if no_proxy {
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|_| Error::new("NETWORK", "网络客户端初始化失败"))?;
        Ok(Self {
            inner: Arc::new(Inner {
                profile,
                client,
                no_proxy,
                state: Mutex::new(State {
                    store,
                    document,
                    session_generation: 0,
                    member_requests: Default::default(),
                    tuning,
                    next_qr_flow_id: 0,
                    active_qr: None,
                    active_coupon: None,
                    previews: Vec::new(),
                    feature_uses: Default::default(),
                }),
            }),
        })
    }
    fn lock_state(&self) -> std::sync::MutexGuard<'_, State> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    pub fn tuning(&self) -> tuning::TuningProfile {
        self.lock_state().tuning.clone()
    }
    pub fn apply_tuning(&self, patch: &Value) -> Result<tuning::TuningProfile> {
        let next = {
            let mut state = self.lock_state();
            let merged = tuning::TuningProfile::from_patch(&state.tuning, patch)?;
            if merged != state.tuning {
                merged.save_to_dir(&self.inner.profile)?;
                state.tuning = merged.clone();
            }
            merged
        };
        Ok(next)
    }
    pub fn reset_tuning(&self) -> Result<tuning::TuningProfile> {
        let defaults = tuning::TuningProfile::default();
        let mut state = self.lock_state();
        defaults.save_to_dir(&self.inner.profile)?;
        state.tuning = defaults.clone();
        Ok(defaults)
    }
    pub fn http_client(&self) -> Client {
        self.inner.client.clone()
    }
    pub fn is_no_proxy(&self) -> bool {
        self.inner.no_proxy
    }
    /// Strictly zero-PII normalized membership speed tier cached from `/1/clouddrive/member`.
    pub fn member_tier(&self) -> String {
        let state = self.lock_state();
        session::normalized_member_tier_token(
            state.document["account"]["memberTier"]
                .as_str()
                .unwrap_or(""),
        )
        .to_string()
    }
    pub fn profile_dir(&self) -> PathBuf {
        self.inner.profile.clone()
    }
    pub fn cookie_header(&self) -> String {
        session::cookie_header(&self.lock_state().document)
    }
    /// A CDN may receive only Cookies whose original host/domain and path match.
    /// HTTP, external hosts and URL userinfo always receive an empty header.
    pub fn cookie_header_for_url(&self, url: &Url) -> String {
        session::cookie_header_for_url(&self.lock_state().document, url)
    }
    pub fn earliest_critical_cookie_expiry_ms(&self) -> Option<i64> {
        session::earliest_critical_cookie_expiry_ms(&self.lock_state().document)
    }
    /// A single authenticated session. Never broaden a host-only cookie or
    /// mix credentials for different users when resolving a sibling service.
    pub fn shared_cookie_in_session(&self, generation: u64, url: &Url) -> Option<String> {
        let state = self.lock_state();
        if generation != state.session_generation || !session::fast_selected(&state.document) {
            return None;
        }
        session::shared_login_header(&state.document, url)
    }
    pub fn active_coupon_info(&self) -> Option<(f64, Option<String>)> {
        let mut state = self.lock_state();
        let now = session::now_ms();
        if let Some(c) = state.active_coupon.as_ref() {
            if c.expires_at_ms > now && c.accel_ratio > 0.0 {
                return Some((c.accel_ratio, c.task_id.clone()));
            }
        }
        state.active_coupon = None;
        None
    }
    pub fn account_user_id(&self) -> Option<String> {
        let state = self.lock_state();
        if session::account_state(&state.document)["loggedIn"] != true {
            return None;
        }
        state.document["account"]["userId"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty() && id.len() <= 256)
            .map(str::to_owned)
    }
    pub async fn flush_session_keepalive(&self) -> Result<Value> {
        let generation = self.session_generation();
        if self.cookie_header().is_empty() {
            return Ok(json!({ "ok": false, "alive": false, "refreshed": false }));
        }
        let (prev_expiry, prev_snapshot) = {
            let state = self.lock_state();
            (
                session::earliest_critical_cookie_expiry_ms(&state.document),
                critical_cookie_snapshot(&state.document),
            )
        };
        let _ = self
            .get_in_session(generation, "/1/clouddrive/config", &[])
            .await?;
        let (next_expiry, next_snapshot) = {
            let state = self.lock_state();
            (
                session::earliest_critical_cookie_expiry_ms(&state.document),
                critical_cookie_snapshot(&state.document),
            )
        };
        let expiry_extended = match (prev_expiry, next_expiry) {
            (Some(a), Some(b)) => b > a,
            (None, Some(_)) => true,
            _ => false,
        };
        let refreshed = expiry_extended || next_snapshot != prev_snapshot;
        Ok(json!({
            "ok": true,
            "alive": true,
            "refreshed": refreshed,
            "prevExpiryMs": prev_expiry,
            "nextExpiryMs": next_expiry,
        }))
    }
    /// A generation is valid only for this running Core instance. It changes on
    /// successful login replacement/logout, never during ordinary Cookie rotation.
    pub fn session_generation(&self) -> u64 {
        self.lock_state().session_generation
    }
    fn request_generation(&self, params: &Value) -> Result<u64> {
        match params.get("_expectedSessionGeneration") {
            None => Ok(self.session_generation()),
            Some(value) => {
                let generation = value.as_u64().ok_or_else(|| Error::new("INVALID_ARG", "账号会话参数无效"))?;
                self.ensure_session(generation)?;
                Ok(generation)
            }
        }
    }
    pub fn ensure_session(&self, generation: u64) -> Result<()> {
        if self.session_generation() != generation {
            Err(Error::new("ABORTED", "账号已切换，请重新执行操作"))
        } else {
            Ok(())
        }
    }
    /// Durable login binding. It survives process restarts and Cookie rotation;
    /// replacing a login intentionally prevents old tasks from crossing accounts.
    pub fn account_key(&self) -> Option<String> {
        let state = self.lock_state();
        if session::account_state(&state.document)["loggedIn"] != true {
            return None;
        }
        if let Some(binding) = state.document["accountBinding"]
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Some(format!("login:{binding}"));
        }
        state.document["account"]["userId"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty() && id.len() <= 256)
            .map(|id| format!("quark:{id}"))
    }
    /// Validate browser Cookie imports before sending them to the exact API host.
    pub fn cookies_for_api(cookies: Value) -> Result<String> {
        let normalized = session::normalize_external(cookies)?;
        Ok(session::cookie_header(&json!({"cookies": normalized})))
    }
    pub fn settings(&self) -> Value {
        session::settings(&self.lock_state().document)
    }
    pub fn feature_revision(&self) -> u64 {
        self.inner.state.lock().unwrap().document["settings"]["featureRevision"]
            .as_u64().unwrap_or_default()
    }

    pub fn set_settings(&self, patch: Value) -> Result<Value> {
        self.store_settings(patch).map(|(settings, _)| settings)
    }

    pub async fn apply_feature_settings(&self, patch: Value) -> Result<Value> {
        let (settings, stopped) = self.store_settings(patch)?;
        for activity in stopped {
            activity.drain().await;
        }
        Ok(settings)
    }

    fn store_settings(&self, patch: Value) -> Result<(Value, Vec<Arc<Activity>>)> {
        if !patch.is_object() {
            return Err(Error::new("INVALID_ARG", "设置必须是对象"));
        }
        let mut state = self.inner.state.lock().unwrap();
        let before = session::settings(&state.document);
        let selection = patch["downloadChannel"].as_str().map(str::to_owned);
        if selection.is_some() && patch.get("channelGeneration")
            .is_some_and(|g| g.as_u64() != Some(state.session_generation))
        {
            return Err(Error::new("ABORTED", "账号已切换，请重新选择下载通道"));
        }
        if selection.as_deref() == Some("fast")
            && (session::account_state(&state.document)["loggedIn"] != true
                || state.document["accountBinding"].as_str().is_none_or(str::is_empty))
        {
            return Err(Error::new("NEED_LOGIN", "请先登录网盘再开启快传"));
        }
        let mut merged = session::merge_settings(before.clone(), patch);
        let feature_changed = merged != before;
        let revision = before["featureRevision"].as_u64().unwrap_or_default();
        merged["featureRevision"] = json!(revision.saturating_add(u64::from(feature_changed)));
        let mut next = state.document.clone();
        match selection.as_deref() {
            Some("fast") => next["fastDownloadBinding"] = next["accountBinding"].clone(),
            Some("standard") => next["fastDownloadBinding"] = Value::Null,
            _ => {}
        }
        next["settings"] = merged.clone();
        next["savedAt"] = json!(session::now_ms());
        state.store.write(&next)?;
        state.document = next;
        state.previews.retain(|g| if g.feature.enabled(&merged){true}else{g.revoke();false});
        let mut stopped = Vec::new();
        for feature in Feature::ALL {
            if !feature.enabled(&merged) {
                if let Some(activity) = std::mem::take(&mut state.feature_uses[feature as usize]).upgrade() {
                    activity.cancel();
                    stopped.push(activity);
                }
            }
        }
        Ok((merged, stopped))
    }

    pub fn feature_enabled(&self, feature: Feature) -> bool {
        feature.enabled(&self.settings())
    }

    pub async fn run_feature<T>(
        &self, feature: Feature, task: impl std::future::Future<Output = Result<T>>,
    ) -> Result<T> {
        let activity = {
            let mut state = self.inner.state.lock().unwrap();
            if !feature.enabled(&session::settings(&state.document)) {
                return Err(features::disabled());
            }
            let slot = &mut state.feature_uses[feature as usize];
            slot.upgrade().unwrap_or_else(|| {
                let activity = Arc::new(Activity::default());
                *slot = Arc::downgrade(&activity);
                activity
            })
        };
        activity.run(task).await
    }

    pub fn replace_cookies(&self, cookies: Value) -> Result<()> {
        let cookies = session::normalize_external(cookies)?;
        if session::cookie_header(&json!({"cookies": &cookies})).is_empty() {
            return Err(Error::new(
                "INVALID_ARG",
                "登录资料没有可用于夸克 API 的有效 Cookie",
            ));
        }
        self.update_state(None, true, |doc| {
            doc["cookies"] = cookies;
            doc["expired"] = json!(false);
            doc["account"] = Value::Null;
            doc["accountBinding"] = json!(fresh_binding());
            doc["fastDownloadBinding"] = Value::Null;
        })
    }
    /// Verify candidate browser/Web cookies against `/1/clouddrive/config` BEFORE mutating
    /// the persisted session (Q05), and preserve `accountBinding` for the same verified user (Q01).
    pub async fn verify_and_replace_cookies(&self, cookies: Value) -> Result<()> {
        let candidate = self.verify_login(cookies).await?;
        self.commit_login(candidate)
    }

    pub async fn verify_login(&self, cookies: Value) -> Result<VerifiedLogin> {
        let generation = self.session_generation();
        let candidate_cookies = session::normalize_external(cookies)?;
        if session::cookie_header(&json!({ "cookies": &candidate_cookies })).is_empty() {
            return Err(Error::new(
                "INVALID_ARG",
                "登录资料没有可用于夸克 API 的有效 Cookie",
            ));
        }
        let mut candidate_doc = json!({ "cookies": candidate_cookies });
        let url = api_url("/1/clouddrive/config", &[])?;
        let cookie_hdr = session::cookie_header_for_path(&candidate_doc, url.path());
        let mut cookie_val = header::HeaderValue::from_str(&cookie_hdr)
            .map_err(|_| Error::new("INVALID_ARG", "登录资料包含无效 Cookie"))?;
        cookie_val.set_sensitive(true);
        let mut response = self
            .inner
            .client
            .get(url)
            .timeout(Duration::from_secs(15))
            .header(header::REFERER, "https://pan.quark.cn/")
            .header(header::ORIGIN, "https://pan.quark.cn")
            .header(header::ACCEPT, "application/json, text/plain, */*")
            .header(header::COOKIE, cookie_val)
            .send()
            .await
            .map_err(network_error)?;
        let status = response.status().as_u16();
        let set_cookies: Vec<String> = response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|h| h.to_str().ok().map(str::to_owned))
            .collect();
        let env = read_json_bounded(&mut response, 2 * 1024 * 1024, "验证登录资料响应")
            .await
            .map_err(|mut e| {
                e.http_status = Some(status);
                e
            })?;
        if let Some(mut error) = envelope_error(status, &env) {
            error.http_status = Some(status);
            return Err(error);
        }
        if files::number(&env["code"], -1) != 0 || !env["data"].is_object() {
            return Err(Error::new("SERVER", "未能确认登录状态，请重试"));
        }
        if !set_cookies.is_empty() {
            session::merge_set_cookie(&mut candidate_doc, &set_cookies, "/1/clouddrive/config");
        }
        if session::cookie_header(&candidate_doc).is_empty() {
            return Err(Error::new("NEED_LOGIN", "登录信息已失效，请重新登录"));
        }
        let mut verified_uid = server_uid(&env);
        // Config often contains no user ID. Verify the candidate, never the
        // still-active session or an imported __uid value. Profile failure
        // leaves the verified drive login usable without inheriting a grant.
        if verified_uid.is_empty() {
            let endpoint = Url::parse(BROWSER_PROFILE_URL).unwrap();
            if let Some(header) = session::shared_login_header(&candidate_doc, &endpoint) {
                if let Ok(profile) = self
                    .read_browser_profile(generation, endpoint, header, Some(Duration::from_secs(5)))
                    .await
                {
                    verified_uid = server_uid(&profile);
                }
            }
        }
        self.ensure_session(generation)?;
        Ok(VerifiedLogin {
            generation,
            uid: verified_uid,
            cookies: candidate_doc["cookies"].take(),
        })
    }

    pub fn commit_login(&self, login: VerifiedLogin) -> Result<()> {
        let VerifiedLogin { generation, uid: verified_uid, cookies: candidate_cookies } = login;
        self.update_state(Some(generation), true, |doc| {
            let binding = if !verified_uid.is_empty() {
                reuse_or_mint_binding(doc, &verified_uid)
            } else {
                fresh_binding()
            };
            if doc["accountBinding"] != binding {
                doc["fastDownloadBinding"] = Value::Null;
            }
            doc["cookies"] = candidate_cookies;
            doc["expired"] = json!(false);
            doc["account"] = json!({ "userId": verified_uid });
            doc["accountBinding"] = json!(binding);
        })
    }
    #[cfg(test)]
    fn update_in_session(&self, generation: u64, change: impl FnOnce(&mut Value)) -> Result<()> {
        self.update_state(Some(generation), false, change)
    }
    fn update_in_session_if_changed(
        &self,
        generation: u64,
        change: impl FnOnce(&mut Value) -> bool,
    ) -> Result<bool> {
        let mut state = self.lock_state();
        if generation != state.session_generation {
            return Err(Error::new("ABORTED", "账号已切换，请重新执行操作"));
        }
        let mut next = state.document.clone();
        if !change(&mut next) {
            return Ok(false);
        }
        next["savedAt"] = json!(session::now_ms());
        state.store.write(&next)?;
        state.document = next;
        Ok(true)
    }
    fn update_state(
        &self,
        expected: Option<u64>,
        replace_session: bool,
        change: impl FnOnce(&mut Value),
    ) -> Result<()> {
        let mut state = self.lock_state();
        if expected.is_some_and(|g| g != state.session_generation) {
            return Err(Error::new("ABORTED", "账号已切换，请重新执行操作"));
        }
        let mut next = state.document.clone();
        change(&mut next);
        next["savedAt"] = json!(session::now_ms());
        state.store.write(&next)?;
        state.document = next;
        if replace_session {
            for grant in state.previews.drain(..) { grant.revoke(); }
            state.session_generation = state.session_generation.wrapping_add(1);
            state.member_requests = Default::default();
            state.active_qr = None;
            state.next_qr_flow_id = state.next_qr_flow_id.wrapping_add(1);
            state.active_coupon = None;
        }
        Ok(())
    }
    pub async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Value> {
        self.get_in_session(self.session_generation(), path, query)
            .await
    }
    pub async fn post(&self, path: &str, body: Value) -> Result<Value> {
        self.post_in_session(self.session_generation(), path, body)
            .await
    }
    pub async fn get_in_session(
        &self,
        generation: u64,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<Value> {
        self.request(generation, Method::GET, path, query, None)
            .await
    }
    pub async fn post_in_session(&self, generation: u64, path: &str, body: Value) -> Result<Value> {
        self.request(generation, Method::POST, path, &[], Some(body))
            .await
    }
    async fn member_info(&self, generation: u64, timeout: Option<Duration>) -> Result<Value> {
        self.share_member_request(generation, timeout.is_some(), || async move {
            let query = [
                ("fetch_subscribe", "true".into()),
                ("fetch_identity", "true".into()),
                ("_ch", "home".into()),
            ];
            self.get_metadata(generation, "/1/clouddrive/member", &query, timeout)
                .await
        })
        .await
    }

    async fn share_member_request<F: std::future::Future<Output = Result<Value>>>(
        &self,
        generation: u64,
        background: bool,
        fetch: impl FnOnce() -> F,
    ) -> Result<Value> {
        let request = {
            let mut state = self.lock_state();
            if state.session_generation != generation {
                return Err(Error::new("ABORTED", "账号已切换，请重新执行操作"));
            }
            let slot = &mut state.member_requests[usize::from(background)];
            slot.upgrade().unwrap_or_else(|| {
                let request = Arc::new(MemberRequest::new());
                *slot = Arc::downgrade(&request);
                request
            })
        };
        // The weak reference only shares work between overlapping callers.
        let result = request.get_or_init(fetch).await;
        self.ensure_session(generation)?;
        result.clone()
    }

    fn metadata_timeout(&self, params: &Value) -> Option<Duration> {
        let seconds = params["background"]
            .as_bool()
            .filter(|background| *background)
            .and_then(|_| self.settings()["backgroundMetadataTimeoutSeconds"].as_u64())?;
        (seconds != 0).then(|| Duration::from_secs(seconds))
    }

    async fn get_metadata(
        &self,
        generation: u64,
        path: &str,
        query: &[(&str, String)],
        timeout: Option<Duration>,
    ) -> Result<Value> {
        match timeout {
            Some(timeout) => {
                self.request_once(generation, Method::GET, api_url(path, query)?, None, timeout).await
            }
            None => self.get_in_session(generation, path, query).await,
        }
    }

    async fn fetch_browser_account_endpoint(
        &self,
        generation: u64,
        url_str: &str,
        timeout: Option<Duration>,
    ) -> Result<Value> {
        let url = Url::parse(url_str).unwrap();
        let cookie = {
            let state = self.lock_state();
            if generation != state.session_generation {
                return Err(Error::new("ABORTED", "账号已切换，请重新执行操作"));
            }
            session::cookie_header_for_url(&state.document, &url)
        };
        self.read_browser_profile(generation, url, cookie, timeout).await
    }

    async fn read_browser_profile(
        &self,
        generation: u64,
        url: Url,
        cookie: String,
        timeout: Option<Duration>,
    ) -> Result<Value> {
        if cookie.is_empty() {
            return Ok(Value::Null);
        }
        let mut cookie = header::HeaderValue::from_str(&cookie)
            .map_err(|_| Error::new("INVALID_ARG", "账号 Cookie 格式无效"))?;
        cookie.set_sensitive(true);
        let mut response = self
            .inner
            .client
            .get(url)
            .header(header::COOKIE, cookie)
            .header(header::REFERER, "https://pan.quark.cn/")
            .header(header::ORIGIN, "https://pan.quark.cn")
            .header(header::ACCEPT, "application/json, text/plain, */*")
            .timeout(timeout.unwrap_or(Duration::from_secs(20)))
            .send()
            .await
            .map_err(network_error)?;
        if !response.status().is_success() {
            return Err(Error::new("SERVER", "账号资料接口暂不可用"));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network_error)? {
            if bytes.len() + chunk.len() > 65536 {
                return Err(Error::new("SERVER", "账号资料响应过大"));
            }
            bytes.extend_from_slice(&chunk);
        }
        self.ensure_session(generation)?;
        let env: Value =
            serde_json::from_slice(&bytes).map_err(|_| Error::new("SERVER", "账号资料格式无效"))?;
        if env["success"] != true {
            return Err(Error::new("SERVER", "账号资料尚未确认"));
        }
        Ok(
            if env["data"].as_object().is_some_and(|data| !data.is_empty()) {
                env
            } else {
                Value::Null
            },
        )
    }

    async fn browser_account_info(
        &self,
        generation: u64,
        timeout: Option<Duration>,
    ) -> Result<Value> {
        let primary = self
            .fetch_browser_account_endpoint(
                generation,
                BROWSER_PROFILE_URL,
                timeout,
            )
            .await;
        match primary {
            Ok(env) if !env.is_null() => Ok(env),
            Err(e) if e.code == "ABORTED" => Err(e),
            first_result => {
                match self
                    .fetch_browser_account_endpoint(
                        generation,
                        "https://pan.quark.cn/account/info?fr=pc&platform=pc",
                        timeout,
                    )
                    .await
                {
                    Ok(env) if !env.is_null() => Ok(env),
                    Err(e) if e.code == "ABORTED" => Err(e),
                    _ => match first_result {
                        Ok(env) => Ok(env),
                        Err(e) => Err(e),
                    },
                }
            }
        }
    }

    pub(crate) async fn fetch_avatar(&self, url: Url, timeout: Duration) -> Option<String> {
        // The client has no cookie jar and does not follow redirects.
        let mut response = self
            .inner
            .client
            .get(url)
            .timeout(timeout)
            .send()
            .await
            .ok()?;
        if !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|len| len > session::MAX_AVATAR_BYTES as u64)
        {
            return None;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > session::MAX_AVATAR_BYTES {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        session::encode_avatar(&bytes)
    }
    async fn request(
        &self,
        generation: u64,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<Value>,
    ) -> Result<Value> {
        let url = api_url(path, query)?;
        self.ensure_session(generation)?;
        let tries = if method == Method::GET { 3 } else { 1 };
        for attempt in 0..tries {
            self.ensure_session(generation)?;
            let result = self
                .request_once(generation, method.clone(), url.clone(), body.as_ref(), Duration::from_secs(30))
                .await;
            self.ensure_session(generation)?;
            if attempt + 1 == tries
                || result.as_ref().err().is_none_or(|e| {
                    !["NETWORK", "TIMEOUT", "SERVER", "RATE_LIMIT"].contains(&e.code.as_str())
                        || matches!(e.http_status, Some(400 | 413 | 422))
                })
            {
                return result;
            }
            tokio::time::sleep(Duration::from_millis(400 * (1u64 << (attempt * 2).min(4)))).await;
        }
        unreachable!()
    }
    async fn request_once(
        &self,
        generation: u64,
        method: Method,
        url: Url,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Value> {
        let cookie = {
            let state = self.lock_state();
            if state.session_generation != generation {
                return Err(Error::new("ABORTED", "账号已切换，请重新执行操作"));
            }
            session::cookie_header_for_path(&state.document, url.path())
        };
        if cookie.is_empty() {
            return Err(Error::new("NEED_LOGIN", "请先登录夸克网盘"));
        }
        let response_path = url.path().to_owned();
        let mut req = self
            .inner
            .client
            .request(method, url)
            .timeout(timeout)
            .header(header::REFERER, "https://pan.quark.cn/")
            .header(header::ORIGIN, "https://pan.quark.cn")
            .header(header::ACCEPT, "application/json, text/plain, */*")
            .header(header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.8");
        if !cookie.is_empty() {
            let mut sensitive = header::HeaderValue::from_str(&cookie)
                .map_err(|_| Error::new("INVALID_ARG", "登录资料包含无效 Cookie"))?;
            sensitive.set_sensitive(true);
            req = req.header(header::COOKIE, sensitive);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        // POST is never automatically replayed: a timeout may follow a committed write.
        let mut response = req.send().await.map_err(network_error)?;
        let status = response.status().as_u16();
        let with_status = |mut error: Error| {
            error.http_status = Some(status);
            error
        };
        let set_cookies = response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|h| h.to_str().ok().map(str::to_owned))
            .collect::<Vec<_>>();
        // A per-file grant is not a login check. Even HTTP 200 can carry a
        // refusal or malformed JSON and a Set-Cookie that clears the login.
        let scoped_download = response_path == "/1/clouddrive/file/download"
            && body.is_some_and(|b| b["token"].is_string());
        let merge_cookies = || {
            self.update_in_session_if_changed(generation, |doc| {
                session::merge_set_cookie(doc, &set_cookies, &response_path)
            })
        };
        if !scoped_download && !set_cookies.is_empty() {
            merge_cookies()?;
        }
        const MAX_METADATA: usize = 8 * 1024 * 1024;
        if response
            .content_length()
            .is_some_and(|n| n > MAX_METADATA as u64)
        {
            return Err(with_status(Error::new("SERVER", "服务端元数据响应过大")));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|error| with_status(network_error(error)))? {
            if bytes.len().saturating_add(chunk.len()) > MAX_METADATA {
                return Err(with_status(Error::new("SERVER", "服务端元数据响应过大")));
            }
            bytes.extend_from_slice(&chunk);
        }
        self.ensure_session(generation)?;
        let env: Value = serde_json::from_slice(&bytes)
            .map_err(|_| with_status(Error::new("SERVER", "服务端未返回有效 JSON")))?;
        if let Some(mut error) = envelope_error(status, &env) {
            if error.code == "NEED_LOGIN" && scoped_download {
                error.code = "FORBIDDEN".into();
                error.message = "本次下载凭证不可用".into();
            } else if error.code == "NEED_LOGIN" {
                let _ = self.update_in_session_if_changed(generation, |doc| {
                    if doc["expired"] == true {
                        false
                    } else {
                        doc["expired"] = json!(true);
                        true
                    }
                });
            }
            return Err(error);
        }
        if scoped_download && !set_cookies.is_empty() {
            merge_cookies()?;
        }
        Ok(env)
    }
    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        match method {
            "preview.open" => self.preview_open(params).await,
            "preview.close" => self.preview_close(params),
            "auth.status" => Ok(self.call_status()),
            "auth.qrStart" => self.qr_start().await,
            "auth.qrPoll" => self.qr_poll(&params).await,
            "auth.qrCancel" => Ok(self.qr_cancel(&params)),
            "auth.keepalive" => self.flush_session_keepalive().await,
            "coupon.check" => self.coupon_check().await,
            "coupon.consume" => self.coupon_consume(&params).await,
            "auth.verify" => {
                let generation = self.session_generation();
                let state = self.call_status();
                if self.cookie_header().is_empty()
                    || (state["expired"] == true && params["force"] != true)
                {
                    return Ok(state);
                }
                match self
                    .get_in_session(generation, "/1/clouddrive/config", &[])
                    .await
                {
                    Ok(_) => {
                        self.update_in_session_if_changed(generation, |doc| {
                            let mut dirty = false;
                            if doc["expired"] != false {
                                doc["expired"] = json!(false);
                                dirty = true;
                            }
                            if doc["accountBinding"].as_str().is_none_or(str::is_empty) {
                                doc["accountBinding"] = json!(fresh_binding());
                                dirty = true;
                            }
                            dirty
                        })?;
                        Ok(self.call_status())
                    }
                    Err(e) if e.code == "NEED_LOGIN" => Ok(self.call_status()),
                    Err(e) => Err(e),
                }
            }
            "auth.logout" => {
                self.update_state(None, true, |doc| {
                    doc["cookies"] = json!([]);
                    doc["expired"] = json!(false);
                    doc["account"] = Value::Null;
                    doc["accountBinding"] = Value::Null;
                    doc["fastDownloadBinding"] = Value::Null;
                })?;
                Ok(Value::Null)
            }
            "auth.quota" => {
                if params["dlFlow"] == true {
                    let env = self
                        .get("/1/clouddrive/quota/remain", &[("type", "DL_FLOW".into())])
                        .await?;
                    let flow = env["data"].get("DL_FLOW").unwrap_or(&env["data"]);
                    return Ok(
                        json!({"total":files::number(&flow["total"], -1),"used":files::number(&flow["used"], -1),"free":files::number(&flow["remain"], -1)}),
                    );
                }
                let generation = self.session_generation();
                let env = self.member_info(generation, self.metadata_timeout(&params)).await?;
                if let Some(tier) = session::classify_member_tier(&env) {
                    let _ = self.update_in_session_if_changed(generation, |doc| {
                        if !doc["account"].is_object() {
                            doc["account"] = json!({});
                        }
                        if doc["account"]["memberTier"].as_str() == Some(tier) {
                            return false;
                        }
                        doc["account"]["memberTier"] = json!(tier);
                        true
                    });
                }
                Ok(parse_member_quota(&env))
            }
            "auth.getUserInfo" => self.user_info(&params).await,
            "settings.get" => Ok(self.settings()),
            "settings.set" => self.set_settings(params),
            _ if method.starts_with("archive.") => self
                .run_feature(Feature::Archive, self.files_call(method, params))
                .await,
            "fs.library" => self.library(params).await,
            "fs.category" => self.run_feature(Feature::Categories, self.files_call(method,params)).await,
            _ if method.starts_with("fs.") || method.starts_with("recycle.") => {
                self.files_call(method, params).await
            }
            _ if method.starts_with("share.") => self
                .run_feature(Feature::Share, self.share_call(method, params))
                .await,
            _ => Err(Error::new("INVALID_ARG", "未知核心方法")),
        }
    }
    async fn user_info(&self, params: &Value) -> Result<Value> {
        let generation = self.session_generation();
        let timeout = self.metadata_timeout(params);
        let started = std::time::Instant::now();
        let avatar_budget = || {
            let max = Duration::from_secs(5);
            timeout.map_or(max, |t| t.saturating_sub(started.elapsed()).min(max))
        };
        let cached = self.lock_state().document["account"].clone();
        let browser_profile = async {
            let env = self.browser_account_info(generation, timeout).await?;
            let mut profile = json!({});
            session::merge_user_info(&mut profile, &env);
            let avatar_value = &profile["avatar"];
            let has_avatar = session::inline_avatar(avatar_value).is_some()
                || session::avatar_url(avatar_value).is_some();
            let image = if has_avatar {
                self.ensure_session(generation)?;
                self.profile_avatar(avatar_value, &cached, avatar_budget())
                    .await
            } else {
                None
            };
            Ok::<_, Error>((!env.is_null(), profile, has_avatar, image))
        };
        let (member, config, browser) = tokio::join!(
            self.member_info(generation, timeout),
            self.get_metadata(generation, "/1/clouddrive/config", &[], timeout),
            browser_profile,
        );
        let mut info =
            json!({"nickname":"","avatar":"","memberLabel":"","memberTier":"UNKNOWN","userId":""});
        let mut received = false;
        let mut last_error = None;
        for result in [member, config] {
            match result {
                Ok(env) => {
                    received = true;
                    session::merge_user_info(&mut info, &env);
                }
                Err(e) if matches!(e.code.as_str(), "NEED_LOGIN" | "ABORTED") => return Err(e),
                Err(e) => last_error = Some(e),
            }
        }
        let mut from_browser = false;
        let mut image = None;
        match browser {
            Ok((available, profile, has_avatar, browser_image)) => {
                received |= available;
                from_browser = has_avatar;
                image = browser_image;
                if let Some(name) = profile.get("nickname") {
                    info["nickname"] = name.clone();
                }
                if info["userId"] == "" {
                    if let Some(id) = profile.get("userId") {
                        info["userId"] = id.clone();
                    }
                }
            }
            Err(e) if e.code == "ABORTED" => return Err(e),
            Err(e) if last_error.is_none() => last_error = Some(e),
            Err(_) => {}
        }
        if !received {
            return Err(last_error.unwrap_or_else(|| Error::new("SERVER", "无法读取账号资料")));
        }
        if !from_browser {
            self.ensure_session(generation)?;
            image = self
                .profile_avatar(&info["avatar"], &cached, avatar_budget())
                .await;
        }
        self.update_in_session_if_changed(generation, |doc| {
            let cached = &doc["account"];
            session::merge_cached_user_info(&mut info, cached);
            let (avatar, source) = image.unwrap_or_else(|| {
                let avatar = session::inline_avatar(&cached["avatar"])
                    .unwrap_or("")
                    .to_owned();
                let source = session::avatar_url(&cached["avatarSource"])
                    .or_else(|| session::avatar_url(&cached["avatar"]))
                    .map(|url| url.to_string());
                (avatar, source)
            });
            info["avatar"] = json!(avatar);
            info["memberLabel"] = json!(session::member_label(&info));
            let mut account = info.clone();
            if let Some(source) = source {
                account["avatarSource"] = json!(source);
            }
            if doc["account"] == account {
                return false;
            }
            doc["account"] = account;
            if let Some(uid) = info["userId"].as_str().filter(|s| !s.is_empty()) {
                record_user_binding_if_present(doc, uid);
            }
            true
        })?;
        self.ensure_session(generation)?;
        info["sessionGeneration"] = json!(generation);
        Ok(info)
    }

    async fn profile_avatar(
        &self,
        avatar: &Value,
        cached: &Value,
        budget: Duration,
    ) -> Option<(String, Option<String>)> {
        if let Some(inline) = session::inline_avatar(avatar) {
            return Some((inline.to_owned(), None));
        }
        let url = session::avatar_url(avatar)
            .or_else(|| session::avatar_url(&cached["avatarSource"]))
            .or_else(|| session::avatar_url(&cached["avatar"]))?;
        let source = url.to_string();
        if budget.is_zero()
            || (cached["avatarSource"].as_str() == Some(source.as_str())
                && session::inline_avatar(&cached["avatar"]).is_some())
        {
            return None;
        }
        self.fetch_avatar(url, budget)
            .await
            .map(|image| (image, Some(source)))
    }

    fn call_status(&self) -> Value {
        let state = self.lock_state();
        let mut status = session::account_state(&state.document);
        status["fastSelected"] = json!(session::fast_selected(&state.document));
        status["sessionGeneration"] = json!(state.session_generation);
        status
    }

    fn qr_cancel(&self, params: &Value) -> Value {
        let mut state = self.lock_state();
        let tok = params["token"].as_str().map(str::trim).filter(|s| !s.is_empty());
        let flow_id = params["flowId"].as_u64();
        let force = params["force"] == true;
        let should_clear = match (&state.active_qr, tok, flow_id) {
            (None, _, _) => false,
            (Some(_), _, _) if force => true,
            (Some(cur), Some(t), Some(fid)) => cur.token == t && cur.flow_id == fid,
            (Some(cur), Some(t), None) => cur.token == t,
            (Some(cur), None, Some(fid)) => cur.flow_id == fid,
            (Some(_), None, None) => true,
        };
        if should_clear || force || (tok.is_none() && flow_id.is_none()) {
            state.next_qr_flow_id = state.next_qr_flow_id.wrapping_add(1);
            state.active_qr = None;
        }
        json!({ "canceled": should_clear })
    }

    fn reserve_qr_flow(&self) -> u64 {
        let mut state = self.lock_state();
        state.next_qr_flow_id = state.next_qr_flow_id.wrapping_add(1).max(1);
        state.active_qr = None;
        state.next_qr_flow_id
    }

    fn activate_qr(&self, flow_id: u64, token: &str, jar: Value) -> Result<()> {
        {
            let mut state = self.lock_state();
            if flow_id != state.next_qr_flow_id {
                return Err(Error::new("ABORTED", "本轮扫码已结束"));
            }
            state.active_qr = Some(QrFlowState {
                flow_id,
                token: token.to_owned(),
                created_at: std::time::Instant::now(),
                jar,
                service_ticket: None,
                unknown_status_count: 0,
            });
        }
        Ok(())
    }

    pub fn qr_start(&self) -> impl std::future::Future<Output = Result<Value>> + '_ {
        // Reserve before the first await. A slow reply must not supersede a newer QR.
        let flow_id = self.reserve_qr_flow();
        self.start_reserved_qr(flow_id)
    }

    async fn start_reserved_qr(&self, flow_id: u64) -> Result<Value> {
        let request_id = uuid::Uuid::new_v4().to_string();
        let mut url = Url::parse("https://uop.quark.cn/cas/ajax/getTokenForQrcodeLogin")
            .map_err(|_| Error::new("SERVER", "登录服务地址无效"))?;
        url.query_pairs_mut()
            .append_pair("client_id", "532")
            .append_pair("v", "1.2")
            .append_pair("request_id", &request_id);
        let mut resp = self
            .inner
            .client
            .get(url)
            .header(header::USER_AGENT, QR_WEB_USER_AGENT)
            .header(header::REFERER, "https://pan.quark.cn/")
            .header(header::ORIGIN, "https://pan.quark.cn")
            .header(header::ACCEPT, "application/json, text/plain, */*")
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(network_error)?;
        if !resp.status().is_success() {
            return Err(Error::new("SERVER", "无法获取扫码登录令牌，请稍后重试"));
        }
        let set_cookies: Vec<String> = resp
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|h| h.to_str().ok().map(str::to_owned))
            .collect();
        let body = read_json_bounded(&mut resp, 2 * 1024 * 1024, "扫码登录令牌响应").await?;
        let token = body["data"]["members"]["token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| Error::new("SERVER", "无法解析扫码登录令牌"))?;
        let mut jar = json!({ "cookies": [] });
        session::merge_set_cookie_for_host(
            &mut jar,
            &set_cookies,
            "uop.quark.cn",
            "/cas/ajax/getTokenForQrcodeLogin",
            false,
        );
        self.activate_qr(flow_id, token, jar)?;
        let mut token_url = Url::parse("https://su.quark.cn/4_eMHBJ")
            .map_err(|_| Error::new("SERVER", "二维码链接构造失败"))?;
        token_url.query_pairs_mut().append_pair("token", token);
        let qr_url = format!(
            "{}&client_id=532&ssb=weblogin&uc_param_str=&uc_biz_str=S:custom|OPT:SAREA@0|OPT:IMMERSIVE@1|OPT:BACK_BTN_STYLE@0",
            token_url.as_str()
        );
        let svg = qr::render_svg(&qr_url)
            .map_err(|_| Error::new("SERVER", "二维码渲染失败"))?;
        Ok(json!({
            "token": token,
            "flowId": flow_id,
            "requestId": request_id,
            "qrSvg": svg,
            "expiresInSec": 180,
        }))
    }

    async fn qr_poll(&self, params: &Value) -> Result<Value> {
        let token = params["token"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .ok_or_else(|| Error::new("INVALID_ARG", "缺少有效的扫码登录令牌"))?;
        let requested_flow_id = params["flowId"].as_u64();
        let request_id = params["requestId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

        let (flow_id, mut jar, cached_st) = {
            let mut state = self.lock_state();
            let Some(active) = state.active_qr.as_ref() else {
                return Ok(json!({ "state": "canceled" }));
            };
            if active.token != token
                || requested_flow_id.is_some_and(|fid| fid != active.flow_id)
            {
                return Ok(json!({ "state": "canceled" }));
            }
            if active.service_ticket.is_none()
                && active.created_at.elapsed() >= Duration::from_secs(180)
            {
                state.active_qr = None;
                return Ok(json!({ "state": "expired" }));
            }
            (active.flow_id, active.jar.clone(), active.service_ticket.clone())
        };

        let st = if let Some(existing_st) = cached_st {
            existing_st
        } else {
            let mut url = Url::parse("https://uop.quark.cn/cas/ajax/getServiceTicketByQrcodeToken")
                .map_err(|_| Error::new("SERVER", "登录服务地址无效"))?;
            url.query_pairs_mut()
                .append_pair("client_id", "532")
                .append_pair("v", "1.2")
                .append_pair("token", token)
                .append_pair("request_id", &request_id);
            let uop_cookie = session::cookie_header_for_url(&jar, &url);
            let mut req = self
                .inner
                .client
                .get(url)
                .header(header::USER_AGENT, QR_WEB_USER_AGENT)
                .header(header::REFERER, "https://pan.quark.cn/")
                .header(header::ORIGIN, "https://pan.quark.cn")
                .header(header::ACCEPT, "application/json, text/plain, */*")
                .timeout(Duration::from_secs(8));
            if !uop_cookie.is_empty() {
                if let Ok(mut hv) = header::HeaderValue::from_str(&uop_cookie) {
                    hv.set_sensitive(true);
                    req = req.header(header::COOKIE, hv);
                }
            }
            let mut resp = req.send().await.map_err(network_error)?;
            if !resp.status().is_success() {
                return Err(Error::new("SERVER", "轮询扫码状态失败，请稍后重试"));
            }
            let poll_cookies: Vec<String> = resp
                .headers()
                .get_all(header::SET_COOKIE)
                .iter()
                .filter_map(|h| h.to_str().ok().map(str::to_owned))
                .collect();
            session::merge_set_cookie_for_host(
                &mut jar,
                &poll_cookies,
                "uop.quark.cn",
                "/cas/ajax/getServiceTicketByQrcodeToken",
                false,
            );
            let body = read_json_bounded(&mut resp, 2 * 1024 * 1024, "扫码状态响应").await?;
            let status_code = body["status"].as_i64().unwrap_or(0);
            match status_code {
                50004001 => {
                    let mut state = self.lock_state();
                    match state.active_qr.as_mut() {
                        Some(a) if a.flow_id == flow_id && a.token == token => {
                            a.jar = jar;
                            a.unknown_status_count = 0;
                        }
                        _ => return Ok(json!({ "state": "canceled" })),
                    }
                    return Ok(json!({ "state": "waiting" }));
                }
                50004002..=50004004 => {
                    let mut state = self.lock_state();
                    if state
                        .active_qr
                        .as_ref()
                        .is_some_and(|a| a.flow_id == flow_id && a.token == token)
                    {
                        state.active_qr = None;
                    }
                    return Ok(json!({ "state": "expired" }));
                }
                2000000 => {
                    let ticket = body["data"]["members"]["service_ticket"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| Error::new("SERVER", "扫码确认成功但缺少服务票据"))?
                        .to_owned();
                    let mut state = self.lock_state();
                    match state.active_qr.as_mut() {
                        Some(a) if a.flow_id == flow_id && a.token == token => {
                            a.jar = jar.clone();
                            a.unknown_status_count = 0;
                            a.service_ticket = Some(ticket.clone());
                        }
                        _ => return Ok(json!({ "state": "canceled" })),
                    }
                    ticket
                }
                other => {
                    let exceeded = {
                        let mut state = self.lock_state();
                        match state.active_qr.as_mut() {
                            Some(a) if a.flow_id == flow_id && a.token == token => {
                                a.jar = jar;
                                a.unknown_status_count = a.unknown_status_count.saturating_add(1);
                                if a.unknown_status_count >= 3 {
                                    state.active_qr = None;
                                    true
                                } else {
                                    false
                                }
                            }
                            _ => return Ok(json!({ "state": "canceled" })),
                        }
                    };
                    if exceeded {
                        let mut err = Error::new(
                            "SERVER",
                            format!("扫码服务返回异常状态（{other}），请刷新二维码重试"),
                        );
                        err.biz_code = Some(other);
                        return Err(err);
                    }
                    return Ok(json!({ "state": "waiting" }));
                }
            }
        };

        let mut info_url = Url::parse("https://pan.quark.cn/account/info")
            .map_err(|_| Error::new("SERVER", "账号交换地址无效"))?;
        info_url
            .query_pairs_mut()
            .append_pair("st", &st)
            .append_pair("lw", "scan");
        let jar_cookie_for_info = session::cookie_header_for_url(&jar, &info_url);
        let mut info_req = self
            .inner
            .client
            .get(info_url)
            .header(header::USER_AGENT, QR_WEB_USER_AGENT)
            .header(header::REFERER, "https://pan.quark.cn/")
            .header(header::ORIGIN, "https://pan.quark.cn")
            .header(header::ACCEPT, "application/json, text/plain, */*")
            .timeout(Duration::from_secs(20));
        if !jar_cookie_for_info.is_empty() {
            if let Ok(mut hv) = header::HeaderValue::from_str(&jar_cookie_for_info) {
                hv.set_sensitive(true);
                info_req = info_req.header(header::COOKIE, hv);
            }
        }
        let mut info_resp = info_req.send().await.map_err(network_error)?;
        if !info_resp.status().is_success() {
            return Err(Error::new("SERVER", "扫码凭证交换失败，请稍后重试"));
        }
        let set_cookies: Vec<String> = info_resp
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|h| h.to_str().ok().map(str::to_owned))
            .collect();
        let info_body = read_json_bounded(&mut info_resp, 2 * 1024 * 1024, "扫码账号响应").await?;
        if info_body.get("success") != Some(&Value::Bool(true))
            || info_body.get("data").is_none_or(Value::is_null)
        {
            let mut state = self.lock_state();
            if state
                .active_qr
                .as_ref()
                .is_some_and(|a| a.flow_id == flow_id && a.token == token)
            {
                state.active_qr = None;
            }
            return Err(Error::new(
                "NEED_LOGIN",
                "扫码凭证交换未返回有效账号信息，请刷新二维码重试",
            ));
        }
        let info_cookie_summary = {
            let names = session::summarize_set_cookie_names(&set_cookies);
            if names.is_empty() {
                "none".to_owned()
            } else {
                names.join(",")
            }
        };
        session::merge_set_cookie_for_host(
            &mut jar,
            &set_cookies,
            "pan.quark.cn",
            "/account/info",
            true,
        );
        let filtered_cookies: Vec<Value> = jar["cookies"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|c| c["domain"].as_str() != Some("uop.quark.cn"))
            .cloned()
            .collect();
        let mut candidate_doc = json!({
            "cookies": session::normalize_external(Value::Array(filtered_cookies))?,
        });
        let cfg_url = api_url("/1/clouddrive/config", &[])?;
        let sent_cookie_names = session::cookie_names_for_path(&candidate_doc, cfg_url.path());
        let sent_cookie_summary = if sent_cookie_names.is_empty() {
            "none".to_owned()
        } else {
            sent_cookie_names.join(",")
        };
        let cfg_cookie = session::cookie_header_for_path(&candidate_doc, cfg_url.path());
        let has_session_cookie = sent_cookie_names
            .iter()
            .any(|entry| !entry.starts_with("_UP_"));
        if cfg_cookie.is_empty() || !has_session_cookie {
            let mut state = self.lock_state();
            if state
                .active_qr
                .as_ref()
                .is_some_and(|a| a.flow_id == flow_id && a.token == token)
            {
                state.active_qr = None;
            }
            return Err(Error::new(
                "NEED_LOGIN",
                format!(
                    "扫码登录未获得有效网盘 Cookie，请重试（回传: {info_cookie_summary}; 发送: {sent_cookie_summary}）"
                ),
            ));
        }

        // B05: Verify the newly exchanged session against /1/clouddrive/config BEFORE committing.
        let mut cfg_hv = header::HeaderValue::from_str(&cfg_cookie)
            .map_err(|_| Error::new("NEED_LOGIN", "扫码登录 Cookie 格式无效"))?;
        cfg_hv.set_sensitive(true);
        let mut cfg_resp = self
            .inner
            .client
            .get(cfg_url)
            .timeout(Duration::from_secs(15))
            .header(header::REFERER, "https://pan.quark.cn/")
            .header(header::ORIGIN, "https://pan.quark.cn")
            .header(header::ACCEPT, "application/json, text/plain, */*")
            .header(header::COOKIE, cfg_hv)
            .send()
            .await
            .map_err(network_error)?;
        let cfg_status = cfg_resp.status().as_u16();
        let cfg_set_cookies: Vec<String> = cfg_resp
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|h| h.to_str().ok().map(str::to_owned))
            .collect();
        let cfg_env = read_json_bounded(&mut cfg_resp, 2 * 1024 * 1024, "扫码会话校验响应")
            .await
            .map_err(|mut e| {
                e.http_status = Some(cfg_status);
                e
            })?;
        if let Some(mut error) = envelope_error(cfg_status, &cfg_env) {
            error.http_status = Some(cfg_status);
            if error.code == "NEED_LOGIN" {
                let mut state = self.lock_state();
                if state
                    .active_qr
                    .as_ref()
                    .is_some_and(|a| a.flow_id == flow_id && a.token == token)
                {
                    state.active_qr = None;
                }
            }
            error.message = format!(
                "{}（回传: {info_cookie_summary}; 发送: {sent_cookie_summary}）",
                error.message
            );
            return Err(error);
        }
        if !cfg_set_cookies.is_empty() {
            session::merge_set_cookie(&mut candidate_doc, &cfg_set_cookies, "/1/clouddrive/config");
        }
        if files::number(&cfg_env["code"], -1) != 0 || !cfg_env["data"].is_object()
            || session::cookie_header(&candidate_doc).is_empty()
        {
            return Err(Error::new("NEED_LOGIN", "扫码登录未能确认网盘会话，请重试"));
        }
        let normalized = candidate_doc["cookies"].take();
        let uid = qr_user_id(&info_body, &cfg_env)?;
        let nick = ["nickname", "nickName", "name"]
            .iter()
            .find_map(|k| {
                info_body["data"][*k]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "quark".to_owned());

        {
            let mut state = self.lock_state();
            if !state
                .active_qr
                .as_ref()
                .is_some_and(|a| a.flow_id == flow_id && a.token == token)
            {
                return Ok(json!({ "state": "canceled" }));
            }
            let mut next = state.document.clone();
            let binding = if !uid.is_empty() {
                reuse_or_mint_binding(&mut next, &uid)
            } else {
                fresh_binding()
            };
            next["cookies"] = normalized;
            next["expired"] = json!(false);
            next["account"] = json!({ "userId": uid, "nickname": nick });
            if next["accountBinding"] != binding {
                next["fastDownloadBinding"] = Value::Null;
            }
            next["accountBinding"] = json!(binding);
            next["savedAt"] = json!(session::now_ms());
            state.store.write(&next)?;
            state.document = next;
            for grant in state.previews.drain(..) { grant.revoke(); }
            state.session_generation = state.session_generation.wrapping_add(1);
            state.member_requests = Default::default();
            state.active_qr = None;
            state.next_qr_flow_id = state.next_qr_flow_id.wrapping_add(1);
            state.active_coupon = None;
        }
        let account = self.call_status();
        Ok(json!({
            "state": "ok",
            "verified": true,
            "fastCredReady": account["fastCredReady"],
            "account": account,
        }))
    }

    async fn coupon_check(&self) -> Result<Value> {
        let generation = self.session_generation();
        let tier = self.member_tier();
        if tier != "NORMAL" && tier != "UNKNOWN" {
            return Ok(json!({
                "available": false,
                "effective": false,
                "status": "ALREADY_VIP",
                "durationSec": 0,
            }));
        }
        let env = self
            .post_in_session(generation, "/1/clouddrive/dl_accel_coupon/qualification", json!({}))
            .await;
        match env {
            Ok(v) => {
                let d = &v["data"];
                let status = d["qualification_status"]
                    .as_str()
                    .unwrap_or("UNQUALIFIED")
                    .to_ascii_uppercase();
                let coupon = &d["coupon"];
                let product_id = coupon["product_id"].as_str().unwrap_or("").trim();
                let duration_sec = files::number(&coupon["product_last"], 30).max(0);
                let expired_left_ms = files::number(&coupon["expired_left"], 0).max(0);
                let remaining_sec = expired_left_ms / 1000;
                let accel_ratio = parse_coupon_ratio(&d["accel_ratio"]);
                let available = status == "QUALIFIED" && !product_id.is_empty();
                let effective = status == "EFFECTIVE";
                if effective && expired_left_ms > 0 {
                    let mut state = self.lock_state();
                    if state.session_generation != generation { return Err(Error::new("ABORTED", "账号已切换")); }
                    let expires_at = session::now_ms().saturating_add(expired_left_ms);
                    let existing_task = state
                        .active_coupon
                        .as_ref()
                        .and_then(|c| c.task_id.clone());
                    state.active_coupon = Some(ActiveCoupon {
                        accel_ratio: if accel_ratio > 0.0 { accel_ratio } else { 2.0 },
                        expires_at_ms: expires_at,
                        task_id: existing_task,
                    });
                }
                Ok(json!({
                    "available": available,
                    "effective": effective,
                    "status": status,
                    "productId": product_id,
                    "durationSec": if available || effective { duration_sec } else { 0 },
                    "remainingSec": if effective { remaining_sec } else { 0 },
                    "accelRatio": accel_ratio,
                }))
            }
            Err(e)
                if matches!(
                    e.code.as_str(),
                    "COUPON_UNQUALIFIED" | "COUPON_EXPIRED" | "NOT_FOUND" | "FORBIDDEN"
                ) =>
            {
                Ok(json!({
                    "available": false,
                    "effective": false,
                    "status": "UNQUALIFIED",
                    "durationSec": 0,
                }))
            }
            Err(e) => Err(e),
        }
    }

    async fn coupon_consume(&self, params: &Value) -> Result<Value> {
        let generation = self.request_generation(params)?;
        let product_id = params["productId"]
            .as_str()
            .or_else(|| params["product_id"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(|| Error::new("INVALID_ARG", "缺少有效的加速体验券编号"))?;
        let duration_sec = params["durationSec"]
            .as_i64()
            .or_else(|| params["product_last"].as_i64())
            .filter(|&v| v > 0 && v <= 3600)
            .unwrap_or(30);
        let task_id = params["taskId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .map(str::to_owned);
        let env = self
            .post_in_session(
                generation,
                "/1/clouddrive/dl_accel_coupon/consume",
                json!({
                    "product_id": product_id,
                    "product_last": duration_sec,
                }),
            )
            .await?;
        let d = &env["data"];
        let accel_ratio = parse_coupon_ratio(&d["accel_ratio"]);
        let actual_duration = files::number(
            d.get("duration").or_else(|| d.get("product_last")).unwrap_or(&Value::Null),
            duration_sec,
        )
        .clamp(1, 3600);
        let expires_at_ms = session::now_ms().saturating_add(actual_duration * 1000);
        let effective = accel_ratio > 0.0 || d["effective"] == true;
        if effective {
            let ratio_val = if accel_ratio > 0.0 { accel_ratio } else { 2.0 };
            let mut state = self.lock_state();
            if state.session_generation != generation { return Err(Error::new("ABORTED", "账号已切换")); }
            state.active_coupon = Some(ActiveCoupon {
                accel_ratio: ratio_val,
                expires_at_ms,
                task_id: task_id.clone(),
            });
        }
        Ok(json!({
            "consumed": true,
            "effective": effective,
            "durationSec": actual_duration,
            "expiresAtMs": expires_at_ms,
            "accelRatio": accel_ratio,
            "taskId": task_id,
        }))
    }
}

async fn read_json_bounded(
    response: &mut reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<Value> {
    if response
        .content_length()
        .is_some_and(|n| n > max_bytes as u64)
    {
        return Err(Error::new("SERVER", format!("{label}过大")));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            return Err(Error::new("SERVER", format!("{label}过大")));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| Error::new("SERVER", format!("{label}格式无效")))
}

fn parse_coupon_ratio(v: &Value) -> f64 {
    let raw = v
        .as_f64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
        .unwrap_or(0.0);
    if raw.is_finite() && raw > 0.0 {
        (raw * 100.0).round() / 100.0
    } else {
        0.0
    }
}

fn critical_cookie_snapshot(doc: &Value) -> Vec<(String, String, Option<i64>)> {
    let mut items: Vec<(String, String, Option<i64>)> = doc["cookies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let name = c["name"].as_str()?;
            if !matches!(name, "__pus" | "__kp" | "__kps" | "__uid" | "__puus") {
                return None;
            }
            let val = c["value"].as_str().unwrap_or("");
            Some((name.to_owned(), val.to_owned(), c["expires"].as_i64()))
        })
        .collect();
    items.sort();
    items
}

const BROWSER_PROFILE_URL: &str = "https://pan.quark.cn/desktop/account/userinfo";

fn qr_user_id(profile: &Value, config: &Value) -> Result<String> {
    let uid = server_uid(profile);
    let drive_uid = server_uid(config);
    if !uid.is_empty() && !drive_uid.is_empty() && uid != drive_uid {
        return Err(Error::new("NEED_LOGIN", "扫码账号与网盘账号不一致，请重试"));
    }
    Ok(if uid.is_empty() { drive_uid } else { uid })
}

fn server_uid(env: &Value) -> String {
    for container in [
        &env["data"],
        &env["data"]["user_info"],
        &env["data"]["userInfo"],
        &env["data"]["member_info"],
        &env["data"]["member"],
        env,
    ] {
        for k in ["uid", "ucid", "userId", "user_id", "originUid"] {
            if let Some(id) = container[k]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "0" && s.len() <= 256)
                .map(str::to_owned)
                .or_else(|| container[k].as_u64().filter(|n| *n > 0).map(|n| n.to_string()))
            {
                return id;
            }
        }
    }
    String::new()
}

fn reuse_or_mint_binding(doc: &mut Value, uid: &str) -> String {
    if !doc["userBindings"].is_object() {
        doc["userBindings"] = json!({});
    }
    if let Some(existing) = doc["userBindings"][uid]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return existing.to_owned();
    }
    let binding = fresh_binding();
    if let Some(map) = doc["userBindings"].as_object_mut() {
        if map.len() >= 16 {
            if let Some(first_key) = map.keys().next().cloned() {
                map.remove(&first_key);
            }
        }
        map.insert(uid.to_owned(), json!(binding));
    }
    binding
}

fn record_user_binding_if_present(doc: &mut Value, uid: &str) {
    let Some(binding) = doc["accountBinding"]
        .as_str()
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned)
    else {
        return;
    };
    if !doc["userBindings"].is_object() {
        doc["userBindings"] = json!({});
    }
    if let Some(map) = doc["userBindings"].as_object_mut() {
        if !map.contains_key(uid) {
            if map.len() >= 16 {
                if let Some(first_key) = map.keys().next().cloned() {
                    map.remove(&first_key);
                }
            }
            map.insert(uid.to_owned(), json!(binding));
        }
    }
}

fn parse_member_quota(env: &Value) -> Value {
    let data = &env["data"];
    let pick = |keys: &[&str]| -> i64 {
        for container in [data, &data["member_info"], &data["quota"], env] {
            if let Some(obj) = container.as_object() {
                for &k in keys {
                    if let Some(v) = obj.get(k) {
                        let n = files::number(v, -1);
                        if n >= 0 {
                            return n;
                        }
                    }
                }
            }
        }
        -1
    };
    let total = pick(&["total_capacity", "total", "capacity", "space_total"]);
    let used = pick(&["use_capacity", "used_capacity", "used", "space_used"]);
    let explicit_free = pick(&["free_capacity", "remain_capacity", "free", "remain"]);
    let free = if total >= 0 && used >= 0 {
        (total - used).max(0)
    } else if explicit_free >= 0 {
        explicit_free
    } else {
        -1
    };
    json!({"total": total, "used": used, "free": free})
}

fn api_url(path: &str, query: &[(&str, String)]) -> Result<Url> {
    let base = Url::parse(API_ORIGIN).unwrap();
    let mut url = base
        .join(path)
        .map_err(|_| Error::new("INVALID_ARG", "API 路径无效"))?;
    if url.origin() != base.origin()
        || !url.path().starts_with("/1/clouddrive/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return Err(Error::new("FORBIDDEN", "禁止向非夸克 API 地址发送登录资料"));
    }
    {
        let mut pairs = url.query_pairs_mut();
        pairs
            .append_pair("pr", "ucpro")
            .append_pair("fr", "pc")
            .append_pair("uc_param_str", UC_PARAMS)
            .append_pair("device_model", &device_model());
        for (key, value) in query {
            if !["pr", "fr", "uc_param_str", "device_model"].contains(key) {
                pairs.append_pair(key, value);
            }
        }
    }
    Ok(url)
}
fn network_error(e: reqwest::Error) -> Error {
    // reqwest::Error may include signed URLs; never propagate its Display string.
    if e.is_timeout() {
        Error::new("TIMEOUT", "请求超时，请检查网络")
    } else {
        Error::new("NETWORK", "网络请求失败，请检查网络连接和代理")
    }
}
fn envelope_error(http_status: u16, env: &Value) -> Option<Error> {
    if !env.is_object() {
        return Some(Error::new("SERVER", "服务端未返回有效 API 包络"));
    }
    let biz = if env["code"].is_null() {
        0
    } else {
        files::number(&env["code"], i64::MIN)
    };
    let status = if env["status"].is_null() {
        http_status as i64
    } else {
        files::number(&env["status"], i64::MIN)
    };
    if (200..300).contains(&http_status) && (200..300).contains(&status) && biz == 0 {
        return None;
    }
    let message = env["message"].as_str().unwrap_or("");
    let capacity = biz == 32003
        && (message.to_ascii_lowercase().contains("capacity")
            || !env["metadata"]["missing_capacity"].is_null());
    let (code, fallback) = if capacity {
        ("NO_SPACE", "网盘容量不足")
    } else if biz == 27001 {
        ("ARCHIVE_NEED_PWD", "该压缩包已加密，请输入解压密码")
    } else if biz == 27002 {
        ("ARCHIVE_PWD_ERROR", "解压密码不正确，请重新输入")
    } else if biz == 23008 {
        ("CONFLICT", "目标位置已存在同名文件或目录")
    } else if biz == 26101 {
        ("ARCHIVE_DAMAGED", "压缩包已损坏或无法读取")
    } else if biz == 26102 || biz == 26106 || biz == 32030 {
        ("ARCHIVE_TOO_LARGE", "压缩包或解压后体积超出云解压限制")
    } else if biz == 26103 {
        ("ARCHIVE_UNSUPPORTED", "暂不支持云解压该压缩包格式")
    } else if biz == 26104 {
        ("ARCHIVE_TOO_MANY_FILES", "压缩包内文件数量过多，超出云端预览或解压限制")
    } else if biz == 26105 {
        ("SERVER", "云解压服务繁忙，请稍后重试")
    } else if biz == 32019 {
        ("RATE_LIMIT", "同时进行的云解压任务数已达上限，请稍后再试")
    } else if biz == 32020 {
        ("FORBIDDEN", "当前账号免费云解压次数已用完（需会员权益）")
    } else if biz == 41006 || biz == 41009 {
        ("SHARE_NOT_FOUND", "分享链接不存在或已被删除")
    } else if biz == 41007 {
        ("SHARE_BAD_PASSCODE", "提取码不正确，请重新输入")
    } else if biz == 41008 {
        ("SHARE_NEED_PASSCODE", "该分享已加密，请输入提取码")
    } else if biz == 41010 || biz == 41026 || biz == 41028 {
        ("SHARE_ILLEGAL", "该分享内容违规，无法访问")
    } else if biz == 41011 || biz == 41012 || biz == 41019 {
        ("SHARE_EXPIRED", "分享链接已失效或被取消")
    } else if biz == 41016 {
        ("SHARE_STOKEN_EXPIRED", "分享访问凭证已过期，请重新解析")
    } else if biz == 41022 || biz == 41023 {
        ("SHARE_AUDITING", "该分享正在审核中，请稍后再试")
    } else if biz == 41029 || biz == 41030 || biz == 41031 {
        ("SHARE_FORBIDDEN", "当前分享受限，无法访问或保存")
    } else if biz == 45058 {
        ("SHARE_READER_LIMIT", "该私密分享已达访问人数上限")
    } else if biz == 41060 {
        (
            "SHARE_DIRECT_FORBIDDEN",
            "该分享不支持免转存直接下载，请先保存到网盘后再下载",
        )
    } else if biz == 43004 {
        ("INVALID_ARG", "本地系统时间偏差较大，请校准系统时间后重试")
    } else if biz == 33303 || biz == 33310 || biz == 33401 {
        ("COUPON_UNQUALIFIED", "当前账号暂无可用的加速体验券")
    } else if biz == 33403 || biz == 33404 {
        ("COUPON_EXPIRED", "加速体验券已失效或已用完")
    } else if matches!(
        biz,
        14002 | 14003 | 14005 | 14007 | 14008 | 14009 | 14010 | 23001 | 23005 | 23010
    ) {
        ("SERVER", "服务暂时繁忙，请稍后重试")
    } else if matches!(biz, 14004 | 14006 | 14013 | 23004) {
        ("NOT_FOUND", "云端文件或任务不存在")
    } else if biz == 14012 || biz == 25005 {
        ("INVALID_ARG", "文件名或请求参数格式无效")
    } else if biz == 14014 {
        ("FORBIDDEN", "文字信息涉及违规")
    } else if biz == 24005 || biz == 23006 || biz == 23018 {
        ("CONFLICT", "文件或文件夹状态已更新，请刷新重试")
    } else if biz == 25004 || biz == 32004 {
        ("NO_SPACE", "文件大小超出网盘限制")
    } else if biz == 28001 || biz == 32005 {
        ("FORBIDDEN", "已超出账号操作次数限制")
    } else if biz == 23027 || biz == 23035 || biz == 23039 {
        ("FORBIDDEN", "该文件受系统保护或状态异常，无法操作")
    } else if biz == 31001 || biz == 31003 || biz == 31004 || http_status == 401 || status == 401 {
        ("NEED_LOGIN", "登录状态已失效，请重新登录")
    } else if biz == 31005 || biz == 31006 || biz == 31007 {
        ("RATE_LIMIT", "账号触发安全风控校验，请稍后再试")
    } else if biz == 32001 || biz == 32002 || biz == 32006 {
        ("QUOTA_EXCEEDED", "超出单次操作数量或容量限制")
    } else if biz == 41001 || biz == 41002 || biz == 41004 || biz == 41005 {
        ("SHARE_INVALID", "分享参数无效或链接格式不正确")
    } else if biz == 41020 {
        (
            "SHARE_FORBIDDEN",
            "该分享暂不支持免转存直接下载，建议先保存到网盘后再下载",
        )
    } else if biz == 41013 || biz == 41015 || biz == 41033 {
        ("SHARE_FORBIDDEN", "该分享暂不可转存或下载")
    } else if biz == 22001 {
        ("FORBIDDEN", "该文件包含违规信息，无法下载或访问")
    } else if biz == 31002 || http_status == 403 || status == 403 {
        ("FORBIDDEN", "没有权限执行该操作")
    } else if biz == 21001 || http_status == 404 || status == 404 {
        ("NOT_FOUND", "资源不存在")
    } else if http_status == 412 || status == 412 || http_status == 429 || status == 429 {
        ("RATE_LIMIT", "请求过于频繁，请稍后再试")
    } else if http_status == 409 || status == 409 {
        ("CONFLICT", "目标位置已存在同名文件或目录")
    } else if biz == 14001 || http_status == 400 || status == 400 {
        ("INVALID_ARG", "请求参数有误")
    } else if biz == 500 || http_status >= 500 || status >= 500 {
        ("SERVER", "服务端暂时不可用，请稍后重试")
    } else {
        ("UNKNOWN", "操作失败，请重试")
    };
    // Remote messages can contain signed URLs or reflected credentials. Expose
    // stable, local error text; protocol codes retain the useful diagnostics.
    let mut error = Error::new(code, fallback);
    error.biz_code = (biz != i64::MIN).then_some(biz);
    error.http_status = Some(http_status);
    Some(error)
}
pub fn device_model() -> String {
    static MODEL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    MODEL
        .get_or_init(|| {
            #[cfg(not(target_os = "windows"))]
            let arch = match std::env::consts::ARCH {
                "aarch64" => "arm64",
                "x86_64" => "x64",
                other => other,
            };
            #[cfg(target_os = "windows")]
            {
                return format!(
                    "Windows 10 {}",
                    if cfg!(target_pointer_width = "64") {
                        "64-bit"
                    } else {
                        "32-bit"
                    }
                );
            }
            #[cfg(not(target_os = "windows"))]
            {
                let release = std::process::Command::new("uname")
                    .arg("-r")
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .and_then(|o| String::from_utf8(o.stdout).ok())
                    .unwrap_or_default();
                format!(
                    "{} {} {}",
                    if cfg!(target_os = "macos") {
                        "macOS (Darwin)"
                    } else {
                        "Linux"
                    },
                    release.trim(),
                    arch
                )
            }
        })
        .clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn qr_rejects_late_response_after_refresh_or_close() {
        let tmp = tempfile::tempdir().unwrap();
        let c = Core::open_no_proxy(tmp.path()).unwrap();
        let old = c.reserve_qr_flow();
        let new = c.reserve_qr_flow();
        c.activate_qr(new, "current", json!({})).unwrap();
        assert_eq!(c.activate_qr(old, "late", json!({})).unwrap_err().code, "ABORTED");
        assert_eq!(c.lock_state().active_qr.as_ref().unwrap().flow_id, new);
        let pending = c.reserve_qr_flow();
        c.qr_cancel(&json!({"force": true}));
        assert_eq!(c.activate_qr(pending, "closed", json!({})).unwrap_err().code, "ABORTED");
        assert!(c.lock_state().active_qr.is_none());
    }

    #[tokio::test]
    async fn verified_login_preserves_binding_and_cannot_reinstate_a_logged_out_session() {
        let tmp = tempfile::tempdir().unwrap();
        let c = Core::open_no_proxy(tmp.path()).unwrap();
        let login = || VerifiedLogin {
            generation: c.session_generation(),
            uid: "fixture-user".to_owned(),
            cookies: json!([{"name":"fixture","value":"test","domain":"quark.cn"}]),
        };
        c.commit_login(login()).unwrap();
        let binding = c.account_key().unwrap();
        assert!(c.verify_and_replace_cookies(json!([])).await.is_err());
        assert_eq!(c.account_key().unwrap(), binding);
        c.commit_login(login()).unwrap();
        assert_eq!(c.account_key().unwrap(), binding);
        let pending = login();
        c.call("auth.logout", Value::Null).await.unwrap();
        assert_eq!(c.commit_login(pending).unwrap_err().code, "ABORTED");
        assert!(c.account_key().is_none());
    }

    #[tokio::test]
    async fn login_binding_survives_restart_and_rotation_but_never_a_new_login() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path()).unwrap();
        let cookies = json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]);
        core.replace_cookies(cookies.clone()).unwrap();
        let first = core.account_key().unwrap();
        let generation = core.session_generation();
        core.update_in_session(generation, |doc| {
            let _ = session::merge_set_cookie(
                doc,
                &["fixture=rotated; Domain=quark.cn; Path=/".into()],
                "/1/clouddrive/config",
            );
        })
        .unwrap();
        assert_eq!(
            Core::open(dir.path()).unwrap().account_key(),
            Some(first.clone())
        );
        core.replace_cookies(cookies).unwrap();
        assert_ne!(core.account_key(), Some(first));
        core.call("auth.logout", Value::Null).await.unwrap();
        assert_eq!(core.account_key(), None);
    }
    #[test]
    fn parse_member_quota_handles_ints_strings_floats_and_nested_fields() {
        let q = parse_member_quota(&json!({
            "data": { "total_capacity": 6597216567296_i64, "use_capacity": 4120287501079_i64 }
        }));
        assert_eq!(q["total"], 6597216567296_i64);
        assert_eq!(q["used"], 4120287501079_i64);
        assert_eq!(q["free"], 2476929066217_i64);

        let q_str = parse_member_quota(&json!({
            "data": { "total_capacity": "10737418240", "use_capacity": 2147483648.0 }
        }));
        assert_eq!(q_str["total"], 10737418240_i64);
        assert_eq!(q_str["used"], 2147483648_i64);
        assert_eq!(q_str["free"], 8589934592_i64);

        let q_empty = parse_member_quota(&json!({"data": {}}));
        assert_eq!(q_empty["total"], -1);
        assert_eq!(q_empty["free"], -1);
    }
    #[test]
    fn api_url_rejects_credential_exfiltration_and_preserves_protocol() {
        for path in [
            "https://evil.example/1/clouddrive/config",
            "//evil.example/1/clouddrive/config",
            "http://drive-pc.quark.cn/1/clouddrive/config",
            "/else",
        ] {
            assert_eq!(api_url(path, &[]).unwrap_err().code, "FORBIDDEN");
        }
        let url = api_url("/1/clouddrive/file/search", &[("q", "A & B".into())]).unwrap();
        let query = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();
        assert_eq!(query.get("uc_param_str").unwrap(), UC_PARAMS);
        assert_eq!(query.get("q").unwrap(), "A & B");
        assert!(!query.get("device_model").unwrap().is_empty());
    }
    #[test]
    fn capacity_is_not_rate_limit_and_unknown_code_is_not_success() {
        let err=envelope_error(400,&json!({"status":400,"code":32003,"message":"capacity limit[{0}]","metadata":{"missing_capacity":100}})).unwrap();
        assert_eq!(err.code, "NO_SPACE");
        assert_eq!(
            envelope_error(429, &json!({"code":32003})).unwrap().code,
            "RATE_LIMIT"
        );
        assert_eq!(
            envelope_error(200, &json!({"code":99999})).unwrap().code,
            "UNKNOWN"
        );
        assert_eq!(
            envelope_error(400, &json!({"code":27001})).unwrap().code,
            "ARCHIVE_NEED_PWD"
        );
        assert_eq!(
            envelope_error(400, &json!({"code":27002})).unwrap().code,
            "ARCHIVE_PWD_ERROR"
        );
        assert_eq!(
            envelope_error(400, &json!({"code":23008})).unwrap().code,
            "CONFLICT"
        );
        assert_eq!(
            envelope_error(400, &json!({"code":26104})).unwrap().code,
            "ARCHIVE_TOO_MANY_FILES"
        );
        assert_eq!(
            envelope_error(400, &json!({"code":32020})).unwrap().code,
            "FORBIDDEN"
        );
        let illegal = envelope_error(400, &json!({"code":22001,"status":400})).unwrap();
        assert_eq!(illegal.code, "FORBIDDEN");
        assert_eq!(illegal.biz_code, Some(22001));
        let deleted = envelope_error(400, &json!({"code":23004,"status":400})).unwrap();
        assert_eq!(deleted.code, "NOT_FOUND");
        assert_eq!(deleted.biz_code, Some(23004));
    }
    #[tokio::test]
    async fn settings_are_durable_and_corruption_never_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path()).unwrap();
        core.call("settings.set", json!({"theme":"dark","downloadParallel":7}))
            .await
            .unwrap();
        drop(core);
        let core = Core::open(dir.path()).unwrap();
        assert_eq!(core.settings()["theme"], "dark");
        assert_eq!(core.settings()["downloadParallel"], 7);
        let file = dir.path().join("session.bin");
        let mut raw = std::fs::read(&file).unwrap();
        assert!(raw.starts_with(b"QCK2"));
        raw[20] ^= 1;
        std::fs::write(&file, &raw).unwrap();
        assert!(Core::open(dir.path()).is_err());
        assert_eq!(std::fs::read(file).unwrap(), raw);
    }
    #[tokio::test]
    async fn failed_persistence_does_not_publish_new_settings() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path()).unwrap();
        let before = core.settings();
        std::fs::create_dir(dir.path().join("session.key")).unwrap();
        assert!(core
            .call("settings.set", json!({"theme":"dark"}))
            .await
            .is_err());
        assert_eq!(core.settings(), before);
    }
    #[tokio::test]
    async fn guest_file_operations_fail_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path()).unwrap();
        assert_eq!(
            core.call("fs.list", json!({})).await.unwrap_err().code,
            "NEED_LOGIN"
        );
    }
    #[test]
    fn malformed_envelopes_and_reflected_credentials_never_become_success_or_error_text() {
        for value in [
            json!([]),
            json!({"code":"denied"}),
            json!({"code":false}),
            json!({"status":"broken"}),
        ] {
            assert!(envelope_error(200, &value).is_some());
        }
        assert!(envelope_error(302, &json!({"code":0})).is_some());
        assert!(envelope_error(200, &json!({"status":200,"code":"0"})).is_none());
        let err = envelope_error(403, &json!({"code":31002,"message":"错误 Cookie=session-secret https://cdn.example/?token=secret"})).unwrap();
        assert!(!err.message.contains("session-secret"));
        assert!(!err.message.contains("token="));
    }

    #[tokio::test]
    async fn background_metadata_timeout_is_configurable_and_bounds_the_response_body() {
        use std::{io::{Read, Write}, net::TcpListener};

        let dir = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(dir.path()).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"local-only","domain":"quark.cn"}])).unwrap();
        let generation = core.session_generation();
        let background = json!({"background":true});
        assert_eq!(core.metadata_timeout(&background), Some(Duration::from_secs(10)));
        assert_eq!(core.metadata_timeout(&Value::Null), None);
        core.call("settings.set", json!({"backgroundMetadataTimeoutSeconds":0})).await.unwrap();
        assert_eq!(core.metadata_timeout(&background), None);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/1/clouddrive/member", listener.local_addr().unwrap())).unwrap();
        let worker = std::thread::spawn(move || {
            for (response, delay_ms) in [
                (b"HTTP/1.1 200 OK\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{".as_slice(), 300),
                (b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 10\r\nConnection: close\r\n\r\n<html>busy".as_slice(), 0),
            ] {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = [0; 4096];
                assert!(socket.read(&mut request).unwrap() > 0);
                socket.write_all(response).unwrap();
                std::thread::sleep(Duration::from_millis(delay_ms));
            }
        });
        let error = core.request_once(generation, Method::GET, url.clone(), None, Duration::from_millis(100))
            .await.unwrap_err();
        assert_eq!(error.code, "TIMEOUT");
        assert_eq!(error.http_status, Some(200));
        let error = core.request_once(generation, Method::POST, url, None, Duration::from_secs(2))
            .await.unwrap_err();
        assert_eq!(error.code, "SERVER");
        assert_eq!(error.http_status, Some(503));
        worker.join().unwrap();
    }

    #[tokio::test]
    async fn overlapping_member_reads_share_one_request_without_crossing_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path()).unwrap();
        let generation = core.session_generation();
        let (started, waiting) = tokio::sync::oneshot::channel();
        let (release, blocked) = tokio::sync::oneshot::channel();
        let first = core.share_member_request(generation, true, async || {
            started.send(()).unwrap();
            blocked.await.unwrap();
            Ok(json!({"value": "old"}))
        });
        let reads = async {
            waiting.await.unwrap();
            let second = core.share_member_request(generation, true, async || {
                panic!("overlapping callers must share the original request")
            });
            let switch = async {
                // A manual read need not wait for the automatic read's time budget.
                let manual = core.share_member_request(generation, false, async || Ok(json!("manual")));
                assert_eq!(manual.await.unwrap(), json!("manual"));
                core.call("auth.logout", Value::Null).await.unwrap();
                let new_generation = core.session_generation();
                let new = core.share_member_request(new_generation, true, async || Ok(json!("new")));
                assert_eq!(new.await.unwrap(), json!("new"));
                release.send(()).unwrap();
            };
            tokio::join!(second, switch).0
        };
        let (first, second) = tokio::join!(first, reads);
        assert_eq!(first.unwrap_err().code, "ABORTED");
        assert_eq!(second.unwrap_err().code, "ABORTED");

        let generation = core.session_generation();
        let retry = core.share_member_request(generation, true, async || Ok(json!("fresh")));
        assert_eq!(retry.await.unwrap(), json!("fresh"));
    }

    #[tokio::test]
    async fn account_generation_is_durable_on_success_and_isolates_stale_updates() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path()).unwrap();
        assert_eq!(core.account_key(), None);
        core.replace_cookies(json!([{"name":"test_only", "value":"first", "domain":"quark.cn"}]))
            .unwrap();
        let generation = core.session_generation();
        let binding = core.account_key();
        core.update_in_session(generation, |doc| doc["account"] = json!({"userId":"123"}))
            .unwrap();
        assert_eq!(core.account_key(), binding);
        assert!(core
            .replace_cookies(json!([{"name":"bad", "value":"none", "domain":"attacker.example"}]))
            .is_err());
        assert_eq!(core.session_generation(), generation);
        assert_eq!(core.account_key(), binding);
        core.call("auth.logout", Value::Null).await.unwrap();
        assert_eq!(core.account_key(), None);
        assert_eq!(core.ensure_session(generation).unwrap_err().code, "ABORTED");
        assert_eq!(
            core.update_in_session(generation, |doc| doc["expired"] = json!(true))
                .unwrap_err()
                .code,
            "ABORTED"
        );
        assert_eq!(core.call_status()["expired"], false);
        let restored = Core::open(dir.path()).unwrap();
        assert_eq!(restored.call_status()["loggedIn"], false);
    }

    #[tokio::test]
    async fn scoped_download_rejection_cannot_replace_or_expire_drive_login() {
        use std::{io::{Read, Write}, net::TcpListener};

        let dir = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(dir.path()).unwrap();
        core.replace_cookies(json!([{"name":"__pus","value":"drive","domain":"quark.cn"}])).unwrap();
        core.set_settings(json!({"downloadChannel":"fast"})).unwrap();
        let generation = core.session_generation();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!(
            "http://{}/1/clouddrive/file/download", listener.local_addr().unwrap()
        )).unwrap();
        let worker = std::thread::spawn(move || {
            for status in ["200 OK", "401 Unauthorized", "401 Unauthorized"] {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = [0; 4096];
                assert!(socket.read(&mut request).unwrap() > 0);
                let body = r#"{"status":401,"code":31004}"#;
                write!(socket, "HTTP/1.1 {status}\r\nSet-Cookie: __pus=stale; Domain=.quark.cn; Path=/\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        for scoped in [true, true, false] {
            let body = if scoped { json!({"token":"fixture"}) } else { json!({}) };
            let error = core.request_once(generation, Method::POST, url.clone(), Some(&body),
                Duration::from_secs(3)).await.unwrap_err();
            if scoped {
                assert_eq!(core.cookie_header(), "__pus=drive");
                assert_eq!(error.code, "FORBIDDEN");
                assert_eq!(core.call_status()["fastSelected"], true);
                let restored = Core::open_no_proxy(dir.path()).unwrap();
                assert_eq!(restored.cookie_header(), "__pus=drive");
                assert_eq!(restored.call_status()["loggedIn"], true);
            } else {
                assert_eq!(error.code, "NEED_LOGIN");
                assert_eq!(core.call_status()["expired"], true);
            }
        }
        worker.join().unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn delayed_old_account_response_cannot_rotate_or_expire_new_account() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            sync::mpsc,
        };
        for with_rotation in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let mut core = Core::open(dir.path()).unwrap();
            Arc::get_mut(&mut core.inner).unwrap().client =
                Client::builder().no_proxy().build().unwrap();
            core.replace_cookies(json!([{"name":"test_only", "value":"old", "domain":"quark.cn"}]))
                .unwrap();
            let generation = core.session_generation();
            let server = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = server.local_addr().unwrap();
            let (arrived_tx, arrived_rx) = mpsc::channel();
            let (release_tx, release_rx) = mpsc::channel();
            let thread = std::thread::spawn(move || {
                let (mut stream, _) = server.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buffer = [0; 1024];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    let count = stream.read(&mut buffer).unwrap();
                    assert_ne!(count, 0);
                    request.extend_from_slice(&buffer[..count]);
                }
                assert!(String::from_utf8_lossy(&request).contains("test_only=old"));
                arrived_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                let body = r#"{"status":401,"code":31001}"#;
                let cookie = if with_rotation {
                    "Set-Cookie: test_only=stale; Domain=.quark.cn; Path=/\r\n"
                } else {
                    ""
                };
                let response = format!("HTTP/1.1 401 Unauthorized\r\n{cookie}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                stream.write_all(response.as_bytes()).unwrap();
            });
            let request_core = core.clone();
            let future = tokio::spawn(async move {
                let url = Url::parse(&format!("http://{address}/1/clouddrive/config")).unwrap();
                // The production public methods only permit the fixed HTTPS origin.
                // This private request function is invoked against loopback for testing.
                request_core
                    .request_once(generation, Method::GET, url, None, Duration::from_secs(30))
                    .await
            });
            tokio::task::spawn_blocking(move || {
                arrived_rx.recv_timeout(Duration::from_secs(5)).unwrap()
            })
            .await
            .unwrap();
            core.replace_cookies(json!([{"name":"test_only", "value":"new", "domain":"quark.cn"}]))
                .unwrap();
            release_tx.send(()).unwrap();
            assert_eq!(future.await.unwrap().unwrap_err().code, "ABORTED");
            thread.join().unwrap();
            assert_eq!(core.cookie_header(), "test_only=new");
            assert_eq!(core.call_status()["expired"], false);
        }
    }

    #[test]
    fn envelope_error_maps_specific_biz_codes_before_generic_http_fallbacks() {
        assert_eq!(
            envelope_error(403, &json!({"status": 403, "code": 43004}))
                .unwrap()
                .code,
            "INVALID_ARG"
        );
        assert_eq!(
            envelope_error(403, &json!({"status": 403, "code": 33401}))
                .unwrap()
                .code,
            "COUPON_UNQUALIFIED"
        );
        assert_eq!(
            envelope_error(400, &json!({"status": 400, "code": 33303}))
                .unwrap()
                .code,
            "COUPON_UNQUALIFIED"
        );
        assert_eq!(
            envelope_error(400, &json!({"status": 400, "code": 33404}))
                .unwrap()
                .code,
            "COUPON_EXPIRED"
        );
        assert_eq!(
            envelope_error(400, &json!({"status": 400, "code": 14002}))
                .unwrap()
                .code,
            "SERVER"
        );
        assert_eq!(
            envelope_error(412, &json!({"status": 412, "code": 0}))
                .unwrap()
                .code,
            "RATE_LIMIT"
        );
    }

    #[test]
    fn keepalive_scheduler_and_coupon_heuristic_behave_as_expected() {
        let sched = KeepaliveScheduler::new();
        let now = 1_800_000_000_000_i64;
        assert!(sched.should_run(now, None));
        assert!(worth_consuming_coupon(100 * 1024 * 1024, "NORMAL"));
        assert!(!worth_consuming_coupon(10 * 1024 * 1024, "NORMAL"));
        assert!(!worth_consuming_coupon(100 * 1024 * 1024, "SUPER_VIP"));
    }

    #[tokio::test]
    async fn one_login_is_enough_and_fast_selection_is_bound_to_the_user() {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(tmp.path()).unwrap();
        let login = |uid: &str| VerifiedLogin {
            generation: core.session_generation(),
            cookies: json!([{"name":"__pus","value":"fixture","domain":"quark.cn","path":"/"}]),
            uid: uid.to_owned(),
        };
        let url = Url::parse("https://pan.quark.cn/desktop/account/userinfo").unwrap();
        assert!(core.set_settings(json!({"downloadChannel":"fast"})).is_err());
        core.commit_login(login("42")).unwrap();
        assert_eq!(core.settings()["downloadChannel"], "standard");
        assert_eq!(core.call_status()["fastCredReady"], true);
        core.set_settings(json!({"downloadChannel":"fast"})).unwrap();
        let old = core.session_generation();
        assert!(core.shared_cookie_in_session(old, &url).is_some());
        assert!(core.shared_cookie_in_session(old, &Url::parse("https://example.org/").unwrap()).is_none());
        core.commit_login(login("42")).unwrap();
        assert!(core.shared_cookie_in_session(old, &url).is_none());
        assert_eq!(core.settings()["downloadChannel"], "fast");
        assert_eq!(Core::open_no_proxy(tmp.path()).unwrap().settings()["downloadChannel"], "fast");
        core.commit_login(login("77")).unwrap();
        assert_eq!(core.settings()["downloadChannel"], "standard");
        let stale = json!({"downloadChannel":"fast","channelGeneration":old});
        assert_eq!(core.set_settings(stale).unwrap_err().code, "ABORTED");
        core.set_settings(json!({"downloadChannel":"fast"})).unwrap();
        core.commit_login(login("")).unwrap();
        assert_eq!(core.settings()["downloadChannel"], "standard");
        core.set_settings(json!({"downloadChannel":"fast"})).unwrap();
        core.call("auth.logout", Value::Null).await.unwrap();
        assert_eq!(core.call_status()["fastCredReady"], false);
        assert_eq!(core.settings()["downloadChannel"], "standard");
    }

    #[test]
    fn legacy_rejection_does_not_disable_the_drive_login_or_trigger_a_send() {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(tmp.path()).unwrap();
        core.replace_cookies(json!([{"name":"__pus","value":"test","domain":"quark.cn"}])).unwrap();
        core.update_state(None, false, |doc| {
            doc["settings"]["downloadChannel"] = json!("fast");
            doc["auxAuth"] = json!({"reauthRequired":true, "ticket":"obsolete"});
        }).unwrap();
        let restored = Core::open_no_proxy(tmp.path()).unwrap();
        let status = restored.call_status();
        assert_eq!(status["loggedIn"], true);
        assert_eq!(status["fastReauthRequired"], false);
        assert_eq!(status["fastSelected"], false);
        assert_eq!(restored.settings()["downloadChannel"], "standard");
        assert!(store::LocalStore::open(tmp.path()).unwrap().1.get("auxAuth").is_none());
    }

    #[test]
    fn split_sessions_and_untrusted_identity_are_not_interchangeable() {
        let mut doc = json!({"cookies":[{"name":"__pus","value":"fixture","domain":"quark.cn"}]});
        let profile = Url::parse(BROWSER_PROFILE_URL).unwrap();
        assert!(session::shared_login_header(&doc, &profile).is_some());
        doc["cookies"].as_array_mut().unwrap().push(json!({"name":"__pus","value":"other","domain":"pan.quark.cn"}));
        assert!(session::shared_login_header(&doc, &profile).is_none());
        assert!(server_uid(&json!({"data":{}, "cookies":[{"name":"__uid","value":"42"}]})).is_empty());
        assert_eq!(qr_user_id(&json!({"data":{"uid":42}}), &json!({})).unwrap(), "42");
        assert!(qr_user_id(&json!({"data":{"uid":42}}), &json!({"data":{"user_id":"other"}})).is_err());
    }

    #[test]
    fn qr_cookie_jar_and_same_user_binding_reuse_work() {
        let mut jar = json!({ "cookies": [] });
        session::merge_set_cookie_for_host(
            &mut jar,
            &[
                "_UP_F7E_8D_=uop-tok; Domain=.quark.cn; Path=/; HttpOnly".into(),
                "_UP_28A_52_=532; Path=/".into(),
            ],
            "uop.quark.cn",
            "/cas/ajax/getTokenForQrcodeLogin",
            false,
        );
        // Domainless pan.quark.cn critical auth cookie must reach drive-pc.quark.cn
        session::merge_set_cookie_for_host(
            &mut jar,
            &[
                "__pus=pus-val; Path=/; HttpOnly".into(),
                "ctoken=pan-only; Path=/".into(),
            ],
            "pan.quark.cn",
            "/account/info",
            true,
        );
        let drive_hdr = session::cookie_header(&jar);
        assert!(drive_hdr.contains("__pus=pus-val"), "drive_hdr={drive_hdr}");
        assert!(drive_hdr.contains("_UP_F7E_8D_=uop-tok"), "drive_hdr={drive_hdr}");
        assert!(!drive_hdr.contains("_UP_28A_52_"), "uop host-only leaked: {drive_hdr}");
        assert!(!drive_hdr.contains("ctoken="), "pan host-only leaked: {drive_hdr}");

        // 1. Domainless & explicit pan.quark.cn/.pan.quark.cn auth cookies must widen to quark.cn Path=/
        let mut jar_explicit = json!({ "cookies": [] });
        session::merge_set_cookie_for_host(
            &mut jar_explicit,
            &[
                "__pus=pus-dom; Domain=pan.quark.cn; Path=/; HttpOnly".into(),
                "__uus=uus-dom; Domain=.pan.quark.cn; Path=/account; HttpOnly".into(),
                "__puus=puus-dom; Domain=pan.quark.cn; HttpOnly".into(),
                "__kps=kps-dom; Domain=.pan.quark.cn".into(),
                "__uid=uid-dom; Path=/account/info".into(),
                "ctoken=pan-secret; Domain=pan.quark.cn; Path=/".into(),
            ],
            "pan.quark.cn",
            "/account/info",
            true,
        );
        let cfg_hdr = session::cookie_header_for_path(&jar_explicit, "/1/clouddrive/config");
        assert!(cfg_hdr.contains("__pus=pus-dom"), "cfg_hdr={cfg_hdr}");
        assert!(cfg_hdr.contains("__uus=uus-dom"), "cfg_hdr={cfg_hdr}");
        assert!(cfg_hdr.contains("__puus=puus-dom"), "cfg_hdr={cfg_hdr}");
        assert!(cfg_hdr.contains("__kps=kps-dom"), "cfg_hdr={cfg_hdr}");
        assert!(cfg_hdr.contains("__uid=uid-dom"), "cfg_hdr={cfg_hdr}");
        assert!(!cfg_hdr.contains("ctoken="), "pan ctoken leaked: {cfg_hdr}");

        // 2. Deletion Set-Cookie scoped to Domain=pan.quark.cn must NEVER remove a live .quark.cn cookie
        session::merge_set_cookie_for_host(
            &mut jar_explicit,
            &[
                "__pus=; Domain=pan.quark.cn; Path=/; Max-Age=0".into(),
                "__uus=deleted; Domain=.pan.quark.cn; Path=/; Max-Age=0".into(),
            ],
            "pan.quark.cn",
            "/account/info",
            true,
        );
        let after_del = session::cookie_header_for_path(&jar_explicit, "/1/clouddrive/config");
        assert!(after_del.contains("__pus=pus-dom"), "live __pus wiped: {after_del}");
        assert!(after_del.contains("__uus=uus-dom"), "live __uus wiped: {after_del}");

        // 3. Zero-PII cookie summary must only emit names/attributes, never secret values
        let summary = session::summarize_set_cookie_names(&[
            "__pus=TOP_SECRET_VALUE; Domain=pan.quark.cn; Path=/; HttpOnly".into(),
            "ctoken=PAN_SECRET; Path=/".into(),
        ]);
        let joined = summary.join(",");
        assert!(joined.contains("__pus(dom=pan.quark.cn,path=/)"), "joined={joined}");
        assert!(!joined.contains("TOP_SECRET_VALUE") && !joined.contains("PAN_SECRET"));

        let mut doc = json!({});
        let b1 = reuse_or_mint_binding(&mut doc, "uid-100");
        let b2 = reuse_or_mint_binding(&mut doc, "uid-100");
        let b_other = reuse_or_mint_binding(&mut doc, "uid-200");
        assert_eq!(b1, b2);
        assert_ne!(b1, b_other);
    }
}

#[tokio::test]
async fn stale_write_generation_is_rejected_before_any_cloud_request() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open_no_proxy(dir.path()).unwrap();
    let old = core.session_generation();
    core.call("auth.logout", Value::Null).await.unwrap();
    for method in [
        "fs.mkdir", "fs.rename", "fs.copy", "fs.move", "fs.remove",
        "fs.revertRevision", "recycle.remove", "recycle.recover", "coupon.consume",
    ] {
        let args = json!({"_expectedSessionGeneration":old});
        assert_eq!(core.call(method, args).await.unwrap_err().code, "ABORTED", "{method}");
    }
}
