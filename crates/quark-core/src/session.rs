use crate::{Error, Result};
use cookie::Cookie;
use serde_json::{json, Value};

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn millis(value: &Value) -> Option<i64> {
    let n = value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))?;
    if !n.is_finite() {
        return None;
    }
    if n <= 0.0 {
        // Explicit non-positive expiry (e.g. epoch 0 or negative timestamp) represents
        // an already-expired cookie, never an eternal session cookie.
        return Some(0);
    }
    Some(if n < 1e11 {
        (n * 1000.0).round() as i64
    } else {
        n.round() as i64
    })
}
fn trusted_domain(domain: &str) -> bool {
    domain.is_empty() || domain == "quark.cn" || domain.ends_with(".quark.cn")
}
fn cookie_valid(name: &str, value: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
        && value
            .bytes()
            .all(|b| matches!(b, 0x21 | 0x23..=0x2b | 0x2d..=0x3a | 0x3c..=0x5b | 0x5d..=0x7e))
}
fn path_matches(request: &str, cookie: &str) -> bool {
    request == cookie
        || (request.starts_with(cookie)
            && (cookie.ends_with('/') || request.as_bytes().get(cookie.len()) == Some(&b'/')))
}
fn cookie_identity(a: &Value, b: &Value) -> bool {
    a["name"] == b["name"] && a["domain"] == b["domain"] && a["path"] == b["path"]
}
pub(crate) fn cookie_header(doc: &Value) -> String {
    cookie_header_for_path(doc, "/1/clouddrive/")
}
pub(crate) fn cookie_header_for_path(doc: &Value, request_path: &str) -> String {
    cookie_header_matching(doc, "drive-pc.quark.cn", request_path)
}
pub(crate) fn cookie_header_for_url(doc: &Value, url: &reqwest::Url) -> String {
    let Some(host) = url.host_str() else {
        return String::new();
    };
    if url.scheme() != "https"
        || !trusted_domain(host)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return String::new();
    }
    cookie_header_matching(doc, host, url.path())
}
fn cookie_header_matching(doc: &Value, request_host: &str, request_path: &str) -> String {
    let now = now_ms();
    let mut cookies = doc["cookies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["expires"].as_i64().is_none_or(|v| v > now))
        .filter(|c| {
            let Some(name) = c["name"].as_str() else {
                return false;
            };
            let Some(value) = c["value"].as_str() else {
                return false;
            };
            let domain = c["domain"].as_str().unwrap_or("").trim_start_matches('.');
            // Missing-domain legacy/import records are API-host-only. Browser
            // hostOnly records never cross to sibling CDN or login hosts.
            let domain_matches = if domain.is_empty() {
                request_host == "drive-pc.quark.cn"
            } else if c["hostOnly"] == true {
                request_host == domain
            } else {
                request_host == domain
                    || request_host
                        .strip_suffix(domain)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            };
            cookie_valid(name, value)
                && domain_matches
                && path_matches(request_path, c["path"].as_str().unwrap_or("/"))
        })
        .collect::<Vec<_>>();
    // RFC 6265 ordering: a specific-path value precedes a same-name root value.
    cookies.sort_by_key(|c| std::cmp::Reverse(c["path"].as_str().unwrap_or("/").len()));
    cookies
        .iter()
        // The upstream filter already guarantees both fields are strings; going through
        // `filter_map` means a future change to that filter degrades to "cookie omitted"
        // rather than a panic on the request path.
        .filter_map(|c| Some(format!("{}={}", c["name"].as_str()?, c["value"].as_str()?)))
        .collect::<Vec<_>>()
        .join("; ")
}
pub(crate) fn earliest_critical_cookie_expiry_ms(doc: &Value) -> Option<i64> {
    let now = now_ms();
    let mut earliest: Option<i64> = None;
    for c in doc["cookies"].as_array().into_iter().flatten() {
        let name = c["name"].as_str().unwrap_or("");
        if !matches!(name, "__pus" | "__kp" | "__kps" | "__uid" | "__puus") {
            continue;
        }
        let Some(exp) = c["expires"].as_i64() else {
            continue;
        };
        if exp <= now {
            return Some(exp);
        }
        earliest = Some(earliest.map_or(exp, |cur| cur.min(exp)));
    }
    earliest
}

/// Retire the separate authorization material left by older builds.
/// Never copy a ticket, device ID or an old rejection into the active session.
pub(crate) fn retire_legacy_auth(doc: &mut Value) -> bool {
    doc.as_object_mut().is_some_and(|obj| obj.remove("auxAuth").is_some())
}

pub(crate) fn fast_selected(doc: &Value) -> bool {
    doc["settings"]["downloadChannel"] == "fast"
        && doc["expired"] != true
        && doc["accountBinding"].as_str().is_some_and(|v| !v.is_empty())
        && doc["fastDownloadBinding"] == doc["accountBinding"]
}

pub(crate) fn account_state(doc: &Value) -> Value {
    let account = &doc["account"];
    let logged_in = !cookie_header(doc).is_empty() && doc["expired"] != true;
    json!({
        "loggedIn": logged_in,
        "expired": doc["expired"] == true && doc["cookies"].as_array().is_some_and(|a| !a.is_empty()),
        "nickname": account["nickname"].as_str().unwrap_or(""),
        "avatar": inline_avatar(&account["avatar"]).unwrap_or(""),
        "memberLabel": member_label(account),
        "memberTier": normalized_member_tier_token(account["memberTier"].as_str().unwrap_or("")),
        "userId": account["userId"].as_str().unwrap_or(""),
        "fastCredReady": logged_in,
        "fastReauthRequired": false
    })
}
pub(crate) fn member_label(account: &Value) -> &str {
    match normalized_member_tier_token(account["memberTier"].as_str().unwrap_or("")) {
        "Z_VIP" => "Z VIP",
        "SUPER_VIP" => "超级会员",
        "88VIP" => "88VIP 会员",
        "EXP_SVIP" => "体验超级会员",
        "EXP_VIP" => "体验会员",
        "VIP" => "VIP 会员",
        "MINI_VIP" => "轻享会员",
        "NORMAL" => "普通用户",
        _ => account["memberLabel"].as_str().unwrap_or(""),
    }
}
pub(crate) fn normalized_member_tier_token(raw: &str) -> &'static str {
    match raw.trim().to_ascii_uppercase().as_str() {
        "Z_VIP" | "ZVIP" => "Z_VIP",
        "SUPER_VIP" | "SVIP" => "SUPER_VIP",
        "88VIP" | "88_VIP" => "88VIP",
        "EXP_SVIP" => "EXP_SVIP",
        "EXP_VIP" => "EXP_VIP",
        "VIP" => "VIP",
        "MINI_VIP" => "MINI_VIP",
        "NORMAL" => "NORMAL",
        _ => "UNKNOWN",
    }
}
pub(crate) fn classify_member_tier(env: &Value) -> Option<&'static str> {
    let candidates = [
        &env["data"],
        &env["data"]["member_info"],
        &env["data"]["member"],
        env,
    ];
    let mut base_tier: Option<&'static str> = None;
    let mut has_88vip_marker = false;
    let mut has_vip88_identity = false;
    for container in candidates {
        has_vip88_identity |= container["vip88_new"] == true;
        if let Some(identities) = container["identity"].as_array() {
            for item in identities {
                let id_type = item["user_identity_type"].as_i64();
                if id_type == Some(4)
                    || (id_type != Some(5) && item["extra"]["vip88_new"] == true)
                {
                    has_vip88_identity = true;
                }
            }
        }
        if let Some(mt) = container["member_type"].as_str() {
            let up = mt.trim().to_ascii_uppercase();
            if up.contains("88") && up.contains("VIP") {
                has_88vip_marker = true;
            }
            let tok = normalized_member_tier_token(&up);
            if tok != "UNKNOWN" && base_tier.is_none() {
                base_tier = Some(tok);
            }
        }
        if let Some(obj) = container["subscribe_pay_channel_map"].as_object() {
            for (k, v) in obj {
                let ku = k.to_ascii_uppercase();
                let vu = v.as_str().unwrap_or("").to_ascii_uppercase();
                if (ku.contains("88") && ku.contains("VIP"))
                    || (vu.contains("88") && vu.contains("VIP"))
                {
                    has_88vip_marker = true;
                }
            }
        }
        if let Some(ch) = container["subscribe_pay_channel"].as_str() {
            let cu = ch.to_ascii_uppercase();
            if cu.contains("88") && cu.contains("VIP") {
                has_88vip_marker = true;
            }
        }
        if let Some(obj) = container["member_status"].as_object() {
            for (k, v) in obj {
                if k.to_ascii_uppercase().contains("88")
                    && (v.as_i64() == Some(4)
                        || v.as_str()
                            .is_some_and(|s| matches!(s.to_ascii_uppercase().as_str(), "VALID" | "EFFECTIVE" | "ACTIVE")))
                {
                    has_88vip_marker = true;
                }
            }
        }
        for label_key in ["member_label", "member_type_name", "vip_label", "vip_name"] {
            if let Some(s) = container[label_key].as_str() {
                let su = s.to_ascii_uppercase();
                if su.contains("88VIP") {
                    has_88vip_marker = true;
                }
            }
        }
    }
    match base_tier {
        Some("Z_VIP") => Some("Z_VIP"),
        Some("SUPER_VIP") => Some("SUPER_VIP"),
        _ if has_vip88_identity => Some("88VIP"),
        Some(other) => {
            if has_88vip_marker
                && matches!(other, "VIP" | "MINI_VIP" | "EXP_SVIP" | "EXP_VIP" | "NORMAL")
            {
                Some("88VIP")
            } else {
                Some(other)
            }
        }
        None if has_88vip_marker => Some("88VIP"),
        None => None,
    }
}
pub(crate) fn normalize_external(value: Value) -> Result<Value> {
    let list = value
        .as_array()
        .ok_or_else(|| Error::new("INVALID_ARG", "Cookie 必须为数组"))?;
    if list.len() > 1024 {
        return Err(Error::new("INVALID_ARG", "Cookie 数量过多"));
    }
    let mut out = Vec::<Value>::new();
    let mut total_bytes = 0usize;
    for c in list {
        let name = c["name"].as_str().unwrap_or("").trim();
        let value = c["value"].as_str().unwrap_or("");
        let domain = c["domain"]
            .as_str()
            .unwrap_or("")
            .trim_start_matches('.')
            .to_ascii_lowercase();
        if !cookie_valid(name, value) || !trusted_domain(&domain) {
            continue;
        }
        let expires = millis(
            c.get("expires")
                .or_else(|| c.get("expirationDate"))
                .unwrap_or(&Value::Null),
        );
        if expires.is_some_and(|v| v <= now_ms()) {
            continue;
        }
        total_bytes = total_bytes.saturating_add(name.len() + value.len() + 2);
        if total_bytes > 64 * 1024 {
            return Err(Error::new("INVALID_ARG", "Cookie 资料过大"));
        }
        let record = json!({"name":name,"value":value,"domain":domain,"path":c["path"].as_str().filter(|p|p.starts_with('/')).unwrap_or("/"),"expires":expires,"hostOnly":c["hostOnly"]==true,"httpOnly":c["httpOnly"]==true,"secure":c["secure"]==true,"sameSite":c["sameSite"]});
        if let Some(index) = out.iter().position(|p| cookie_identity(p, &record)) {
            out[index] = record;
        } else {
            out.push(record);
        }
    }
    Ok(Value::Array(out))
}
pub(crate) fn merge_set_cookie(doc: &mut Value, headers: &[String], response_path: &str) -> bool {
    merge_set_cookie_for_host(doc, headers, "drive-pc.quark.cn", response_path, false)
}

fn is_quark_auth_cookie(name: &str) -> bool {
    matches!(
        name,
        "__pus"
            | "__puus"
            | "__uus"
            | "__kuus"
            | "__kp"
            | "__kps"
            | "__uid"
            | "__pu"
            | "__pc"
            | "b-user-id"
    ) || name.starts_with("__")
}

/// A browser import may contain unrelated sessions for the two hosts.
/// Use only unambiguous credentials applicable to both exact request URLs.
pub(crate) fn shared_login_header(doc: &Value, profile_url: &reqwest::Url) -> Option<String> {
    let drive = cookie_header_for_path(doc, "/1/clouddrive/config");
    let profile = cookie_header_for_url(doc, profile_url);
    fn auth_pairs(header: &str) -> Vec<(&str, &str)> {
        let mut pairs: Vec<_> = header.split("; ")
            .filter_map(|pair| pair.split_once('='))
            .filter(|(name, _)| is_quark_auth_cookie(name))
            .collect();
        pairs.sort_unstable();
        pairs
    }
    let pairs = auth_pairs(&drive);
    if !pairs.iter().any(|(name, value)| matches!(*name, "__pus" | "__puus" | "__kps") && !value.is_empty())
        || pairs.windows(2).any(|p| p[0].0 == p[1].0)
        || pairs != auth_pairs(&profile)
    {
        return None;
    }
    Some(profile)
}

pub(crate) fn summarize_set_cookie_names(headers: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in headers {
        let Ok(parsed) = Cookie::parse(raw.as_str()) else {
            continue;
        };
        let dom = parsed
            .domain()
            .map(|d| d.trim().to_owned())
            .filter(|d| !d.is_empty())
            .unwrap_or_else(|| "host".to_owned());
        let path = parsed.path().unwrap_or("-");
        let empty_tag = if parsed.value().is_empty() { ",empty" } else { "" };
        out.push(format!("{}(dom={dom},path={path}{empty_tag})", parsed.name()));
    }
    out
}

pub(crate) fn cookie_names_for_path(doc: &Value, request_path: &str) -> Vec<String> {
    let now = now_ms();
    doc["cookies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["expires"].as_i64().is_none_or(|v| v > now))
        .filter(|c| {
            let Some(name) = c["name"].as_str() else {
                return false;
            };
            let Some(value) = c["value"].as_str() else {
                return false;
            };
            let domain = c["domain"].as_str().unwrap_or("").trim_start_matches('.');
            let domain_matches = if domain.is_empty() {
                true
            } else if c["hostOnly"] == true {
                "drive-pc.quark.cn" == domain
            } else {
                "drive-pc.quark.cn" == domain
                    || "drive-pc.quark.cn"
                        .strip_suffix(domain)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            };
            cookie_valid(name, value)
                && domain_matches
                && path_matches(request_path, c["path"].as_str().unwrap_or("/"))
        })
        .filter_map(|c| {
            let name = c["name"].as_str()?;
            let dom = c["domain"].as_str().unwrap_or("host");
            let path = c["path"].as_str().unwrap_or("/");
            Some(format!("{name}(dom={dom},path={path})"))
        })
        .collect()
}

pub(crate) fn merge_set_cookie_for_host(
    doc: &mut Value,
    headers: &[String],
    origin_host: &str,
    response_path: &str,
    widen_domainless_auth: bool,
) -> bool {
    let origin = origin_host.trim().trim_start_matches('.').to_ascii_lowercase();
    let original = doc["cookies"].clone();
    let mut cookies = doc["cookies"].as_array().cloned().unwrap_or_default();
    let now = now_ms();
    for raw in headers {
        let Ok(parsed) = Cookie::parse(raw.as_str()) else {
            continue;
        };
        if !cookie_valid(parsed.name(), parsed.value()) {
            continue;
        }
        let explicit_domain = parsed
            .domain()
            .map(|d| d.trim_start_matches('.').to_ascii_lowercase())
            .filter(|d| !d.is_empty());
        let expires = if let Some(age) = parsed.max_age() {
            Some(now.saturating_add(age.whole_seconds().saturating_mul(1000)))
        } else {
            parsed
                .expires_datetime()
                .map(|d| (d.unix_timestamp_nanos() / 1_000_000) as i64)
        };
        let is_deletion = expires.is_some_and(|v| v <= now) || parsed.value().is_empty();
        let should_widen_auth = widen_domainless_auth
            && !is_deletion
            && is_quark_auth_cookie(parsed.name())
            && trusted_domain(&origin);
        let (domain, host_only) = match explicit_domain {
            Some(dom) => {
                if !trusted_domain(&dom) {
                    continue;
                }
                let origin_matches_domain = origin == dom
                    || origin
                        .strip_suffix(&dom)
                        .is_some_and(|prefix| prefix.ends_with('.'));
                if !origin_matches_domain {
                    continue;
                }
                if should_widen_auth && dom == origin {
                    // Quark's /account/info?lw=scan can scope auth cookies to Domain=pan.quark.cn;
                    // widen live Quark auth cookies across *.quark.cn so drive-pc.quark.cn receives them.
                    ("quark.cn".to_owned(), false)
                } else {
                    (dom, false)
                }
            }
            None if should_widen_auth => {
                // Quark's /account/info?lw=scan sometimes sets auth cookies without Domain=;
                // widen live Quark auth cookies across *.quark.cn so drive-pc.quark.cn receives them.
                ("quark.cn".to_owned(), false)
            }
            None => {
                if !trusted_domain(&origin) {
                    continue;
                }
                (origin.clone(), true)
            }
        };
        let default_path = || {
            response_path
                .rsplit_once('/')
                .map(|(prefix, _)| if prefix.is_empty() { "/" } else { prefix })
                .unwrap_or("/")
        };
        let path = match parsed.path().filter(|p| p.starts_with('/')) {
            Some(p) if should_widen_auth && p.starts_with("/account") => "/",
            Some(p) => p,
            None if should_widen_auth => "/",
            None => default_path(),
        };
        let record = json!({"name":parsed.name(),"value":parsed.value(),"domain":domain,"path":path,"expires":expires,"hostOnly":host_only,"httpOnly":parsed.http_only().unwrap_or(false),"secure":parsed.secure().unwrap_or(false),"sameSite":parsed.same_site().map(|s|s.to_string())});
        let old = cookies.iter().position(|c| cookie_identity(c, &record));
        if expires.is_some_and(|v| v <= now) {
            if let Some(index) = old {
                cookies.remove(index);
            }
            continue;
        }
        if let Some(index) = old {
            let prev = &cookies[index];
            let unchanged_except_sliding_expiry = prev["value"] == record["value"]
                && prev["hostOnly"] == record["hostOnly"]
                && prev["httpOnly"] == record["httpOnly"]
                && prev["secure"] == record["secure"]
                && prev["sameSite"] == record["sameSite"]
                && match (prev["expires"].as_i64(), record["expires"].as_i64()) {
                    (Some(a), Some(b)) => b.abs_diff(a) < 300_000,
                    (None, None) => true,
                    _ => false,
                };
            if !unchanged_except_sliding_expiry {
                cookies[index] = record;
            }
        } else {
            cookies.push(record);
        }
    }
    let next = Value::Array(cookies);
    if next == original {
        return false;
    }
    doc["cookies"] = next;
    true
}
pub(crate) fn settings(doc: &Value) -> Value {
    let mut defaults = json!({
            "downloadDir":dirs::download_dir().unwrap_or_else(std::env::temp_dir).to_string_lossy(),
            "askDownloadDir":false,
            "uploadConcurrency":3,
            "downloadConcurrency":2,
            "downloadChannel":"standard",
            "downloadParallel":16,
            "backgroundMetadataTimeoutSeconds":10,
            "downloadStrategy":"auto",
            "uploadPartConcurrency":4,
            "theme":"light",
            "aiBetaEnabled":false,
            "floatingTransferBall":false,
            "floatingUnarchiveWindow":false,
            "serverOptIn":false,
            "telemetryOptIn":false,
            "updateChannel":"stable",
            "announcementTargeting":false,
            "serverPrompted":false,
            "tutorialSeen":false,
            "clipboardShareDetect":true,
            "viewMode":"list",
            "sortBy":"file_type:asc,updated_at:desc"
        });
    crate::features::legacy_defaults(&mut defaults);
    let mut result = merge_settings(defaults, doc["settings"].clone());
    if !fast_selected(doc) {
        result["downloadChannel"] = json!("standard");
    }
    result
}
pub(crate) fn merge_settings(mut base: Value, patch: Value) -> Value {
    let Some(p) = patch.as_object() else {
        return base;
    };
    crate::features::merge(&mut base, p);
    if let Some(dir) = p
        .get("downloadDir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && !s.contains('\0'))
    {
        base["downloadDir"] = json!(dir);
    }
    if let Some(seconds) = p.get("backgroundMetadataTimeoutSeconds").and_then(Value::as_u64) {
        base["backgroundMetadataTimeoutSeconds"] = json!(seconds);
    }
    if let Some(ask) = p.get("askDownloadDir").and_then(Value::as_bool) {
        base["askDownloadDir"] = json!(ask);
    }
    for key in [
        "uploadConcurrency",
        "downloadConcurrency",
        "downloadParallel",
        "uploadPartConcurrency",
    ] {
        if let Some(value) = p
            .get(key)
            .and_then(|v| {
                v.as_f64()
                    .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            })
            .filter(|v| v.is_finite())
        {
            base[key] = json!((value.floor().clamp(1.0, 1_000_000.0) as i64).max(1));
        }
    }
    if let Some(strategy) = p
        .get("downloadStrategy")
        .and_then(Value::as_str)
        .filter(|s| ["auto", "sequential", "parallel"].contains(s))
    {
        base["downloadStrategy"] = json!(strategy);
    }
    if let Some(ch) = p
        .get("downloadChannel")
        .and_then(Value::as_str)
        .filter(|s| ["fast", "standard"].contains(s))
    {
        base["downloadChannel"] = json!(ch);
    }
    if let Some(theme) = p.get("theme") {
        base["theme"] = json!(if theme == "dark" { "dark" } else { "light" });
    }
    if let Some(channel @ ("stable" | "beta")) = p.get("updateChannel").and_then(Value::as_str) {
        base["updateChannel"] = json!(channel);
    }
    if let Some(targeting) = p.get("announcementTargeting").and_then(Value::as_bool) {
        base["announcementTargeting"] = json!(targeting);
    }
    if let Some(opt_in) = p.get("serverOptIn").and_then(Value::as_bool) {
        base["serverOptIn"] = json!(opt_in);
    }
    if let Some(opt_in) = p.get("telemetryOptIn").and_then(Value::as_bool) {
        base["telemetryOptIn"] = json!(opt_in);
    }
    if let Some(prompted) = p.get("serverPrompted").and_then(Value::as_bool) {
        base["serverPrompted"] = json!(prompted);
    }
    if let Some(tut) = p.get("tutorialSeen").and_then(Value::as_bool) {
        base["tutorialSeen"] = json!(tut);
    }
    if let Some(view_mode) = p
        .get("viewMode")
        .and_then(Value::as_str)
        .filter(|s| ["list", "grid"].contains(s))
    {
        base["viewMode"] = json!(view_mode);
    }
    if let Some(sort_by) = p.get("sortBy").and_then(Value::as_str).filter(|s| {
        [
            "file_type:asc,updated_at:desc",
            "file_type:asc,updated_at:asc",
            "file_type:asc,file_name:asc",
            "file_type:asc,file_name:desc",
            "file_type:asc,size:desc",
            "file_type:asc,size:asc",
        ]
        .contains(s)
    }) {
        base["sortBy"] = json!(sort_by);
    }
    base
}
pub(crate) fn merge_cached_user_info(info: &mut Value, cached: &Value) {
    // Reuse only normalized fields of this same generation, never raw API data.
    for key in ["nickname", "memberLabel", "memberTier", "userId"] {
        if info[key]
            .as_str()
            .is_none_or(|s| s.is_empty() || (key == "memberTier" && s == "UNKNOWN"))
        {
            if let Some(value) = cached[key].as_str().filter(|s| !s.is_empty()) {
                info[key] = json!(if key == "memberTier" {
                    normalized_member_tier_token(value)
                } else {
                    value
                });
            }
        }
    }
}
pub(crate) const MAX_AVATAR_BYTES: usize = 512 * 1024;

pub(crate) fn inline_avatar(value: &Value) -> Option<&str> {
    let value = value.as_str()?;
    if value.len() > MAX_AVATAR_BYTES.div_ceil(3) * 4 + 32 {
        return None;
    }
    let (mime, body) = value.strip_prefix("data:image/")?.split_once(";base64,")?;
    (matches!(mime, "png" | "jpeg" | "gif" | "webp") && !body.is_empty()).then_some(value)
}

pub(crate) fn avatar_url(value: &Value) -> Option<reqwest::Url> {
    let raw = value.as_str()?;
    if raw.len() > 4096 {
        return None;
    }
    let mut url = if raw.starts_with("//") {
        reqwest::Url::parse(&format!("https:{raw}"))
    } else {
        reqwest::Url::parse(raw)
    }
    .ok()?;
    let allow_host = matches!(url.host_str(), Some("image.quark.cn" | "image.uc.cn"));
    if !allow_host
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    match url.scheme() {
        "https" => Some(url),
        "http" => {
            url.set_scheme("https").ok()?;
            Some(url)
        }
        _ => None,
    }
}

pub(crate) fn encode_avatar(bytes: &[u8]) -> Option<String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    if bytes.len() > MAX_AVATAR_BYTES {
        return None;
    }
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "jpeg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "webp"
    } else {
        return None;
    };
    Some(format!(
        "data:image/{mime};base64,{}",
        STANDARD.encode(bytes)
    ))
}

pub(crate) fn merge_user_info(out: &mut Value, env: &Value) {
    if out["memberTier"]
        .as_str()
        .is_none_or(|s| s.is_empty() || s == "UNKNOWN")
    {
        if let Some(tier) = classify_member_tier(env) {
            out["memberTier"] = json!(tier);
        }
    }
    let mut candidates = vec![&env["data"], &env["metadata"], env];
    for key in ["user_info", "userInfo", "member_info", "memberInfo"] {
        candidates.push(&env[key]);
        candidates.push(&env["data"][key]);
    }
    for key in ["member", "user", "profile", "account"] {
        candidates.push(&env["data"][key]);
    }
    for value in candidates {
        for (target, keys) in [
            (
                "nickname",
                &[
                    "nickname",
                    "nick_name",
                    "nickName",
                    "user_name",
                    "userName",
                    "display_name",
                    "displayName",
                ][..],
            ),
            (
                "avatar",
                &[
                    "avatarUri",
                    "avatar_uri",
                    "avatar",
                    "avatar_url",
                    "avatarUrl",
                    "head_image",
                    "headImage",
                    "head_img",
                    "headImg",
                    "portrait",
                ][..],
            ),
            (
                "memberLabel",
                &[
                    "member_label",
                    "memberLabel",
                    "member_type_name",
                    "memberTypeName",
                    "vip_label",
                    "vipLabel",
                    "vip_name",
                    "vipName",
                    "member_name",
                    "memberName",
                    "level_name",
                    "levelName",
                ][..],
            ),
            ("userId", &["user_id", "userId", "uid"][..]),
        ] {
            if out[target].as_str().is_some_and(|s| !s.is_empty()) {
                continue;
            }
            if let Some(s) = keys
                .iter()
                .filter_map(|key| {
                    value[*key]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| s.trim().to_owned())
                        .or_else(|| {
                            (target == "userId")
                                .then(|| value[*key].as_u64().map(|n| n.to_string()))
                                .flatten()
                        })
                })
                .next()
            {
                out[target] = json!(s);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn external_seconds_and_api_scope() {
        let out = normalize_external(json!([
            {"name":"a","value":"one","domain":".quark.cn","expires":now_ms()/1000+60},
            {"name":"b","value":"two","domain":"pan.quark.cn","expirationDate":now_ms()/1000+60},
            {"name":"c","value":"evil","domain":"attacker.example"},
            {"name":"d","value":"bad\r\nInjected: value","domain":".quark.cn"}
        ]))
        .unwrap();
        assert_eq!(out.as_array().unwrap().len(), 2);
        assert!(out[0]["expires"].as_i64().unwrap() > now_ms());
        assert_eq!(cookie_header(&json!({"cookies":out})), "a=one");
    }
    #[test]
    fn rotation_and_max_age_precedence() {
        let mut doc =
            json!({"cookies":[{"name":"a","value":"old","domain":"quark.cn","path":"/"}]});
        merge_set_cookie(
            &mut doc,
            &["a=new; Domain=.quark.cn; Path=/; Max-Age=60; Expires=Wed, 01 Jan 2020 00:00:00 GMT".into()],
            "/1/clouddrive/config",
        );
        assert_eq!(cookie_header(&doc), "a=new");
        merge_set_cookie(
            &mut doc,
            &["a=gone; Domain=.quark.cn; Path=/; Max-Age=0".into()],
            "/1/clouddrive/config",
        );
        assert_eq!(cookie_header(&doc), "");
    }
    #[test]
    fn settings_bounds_and_unknown_field_rejection() {
        let s = merge_settings(
            settings(&json!({})),
            json!({"uploadConcurrency":999,"downloadParallel":0,"askDownloadDir":true,"downloadDir":false,"theme":"dark","cookie":"never"}),
        );
        assert_eq!(s["uploadConcurrency"], 999);
        assert_eq!(s["downloadParallel"], 1);
        assert_eq!(s["askDownloadDir"], true);
        assert_eq!(s["theme"], "dark");
        assert!(s.get("cookie").is_none());
        assert!(s["downloadDir"].is_string());
    }
    #[test]
    fn scoped_cookie_rotation_does_not_destroy_sibling_or_specific_path_cookie() {
        let cookies = normalize_external(json!([
            {"name":"same","value":"root","domain":"quark.cn","path":"/"},
            {"name":"same","value":"sibling","domain":"pan.quark.cn","path":"/"},
            {"name":"same","value":"specific","domain":"drive-pc.quark.cn","path":"/1/clouddrive/file"},
            {"name":"host","value":"only","domain":"quark.cn","path":"/","hostOnly":true}
        ])).unwrap();
        assert_eq!(cookies.as_array().unwrap().len(), 4);
        let mut doc = json!({"cookies":cookies});
        assert_eq!(
            cookie_header_for_path(&doc, "/1/clouddrive/file/sort"),
            "same=specific; same=root"
        );
        assert_eq!(
            cookie_header_for_path(&doc, "/1/clouddrive/filename"),
            "same=root"
        );
        merge_set_cookie(
            &mut doc,
            &["same=rotated; Domain=.quark.cn; Path=/".into()],
            "/1/clouddrive/config",
        );
        assert_eq!(
            cookie_header_for_path(&doc, "/1/clouddrive/file/sort"),
            "same=specific; same=rotated"
        );
        merge_set_cookie(
            &mut doc,
            &["same=deleted; Domain=.quark.cn; Path=/; Max-Age=0".into()],
            "/1/clouddrive/config",
        );
        assert_eq!(
            cookie_header_for_path(&doc, "/1/clouddrive/file/sort"),
            "same=specific"
        );
        assert!(doc["cookies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["value"] == "sibling"));
    }

    #[test]
    fn settings_strategies_and_stable_identity_have_no_credential_fallback() {
        let defaults = settings(&json!({}));
        assert_eq!(defaults["downloadParallel"], 16);
        assert_eq!(defaults["uploadConcurrency"], 3);
        assert_eq!(defaults["uploadPartConcurrency"], 4);
        assert_eq!(defaults["downloadChannel"], "standard");
        assert_eq!(defaults["downloadStrategy"], "auto");
        let patched = merge_settings(defaults, json!({"downloadStrategy":"parallel"}));
        assert_eq!(patched["downloadStrategy"], "parallel");
        assert_eq!(
            merge_settings(patched, json!({"downloadStrategy":"arbitrary"}))["downloadStrategy"],
            "parallel"
        );
        let mut account = json!({"userId":""});
        merge_user_info(
            &mut account,
            &json!({"data":{"id":"plan-id", "member_id":"membership-id"},"metadata":{"id":"request-id"}}),
        );
        assert_eq!(account["userId"], "");
        merge_user_info(
            &mut account,
            &json!({"data":{"user_info":{"uid":"stable-user-id"}}}),
        );
        assert_eq!(account["userId"], "stable-user-id");
    }
    #[test]
    fn download_url_cookie_scope_never_leaks_api_host_only_or_path_credentials() {
        let doc = json!({"cookies":[
            {"name":"api", "value":"only", "domain":"drive-pc.quark.cn", "path":"/", "hostOnly":true},
            {"name":"parent", "value":"shared", "domain":"quark.cn", "path":"/"},
            {"name":"file", "value":"scoped", "domain":"quark.cn", "path":"/1/clouddrive/file"},
            {"name":"pan", "value":"login", "domain":"pan.quark.cn", "path":"/", "hostOnly":true}
        ]});
        let parse = |s| reqwest::Url::parse(s).unwrap();
        assert_eq!(
            cookie_header_for_url(&doc, &parse("https://dl-pc.drive.quark.cn/object")),
            "parent=shared"
        );
        assert_eq!(
            cookie_header_for_url(
                &doc,
                &parse("https://drive-pc.quark.cn/1/clouddrive/file/sort")
            ),
            "file=scoped; api=only; parent=shared"
        );
        for url in [
            "http://drive-pc.quark.cn/1/clouddrive/file",
            "https://quark.cn.attacker.example/",
            "https://attacker.example/",
            "https://name@drive-pc.quark.cn/",
        ] {
            assert_eq!(cookie_header_for_url(&doc, &parse(url)), "");
        }
    }
    #[test]
    fn partial_metadata_refresh_preserves_stable_identity_but_updates_present_values() {
        let mut info = json!({"nickname":"new-name", "avatar":"", "memberLabel":"", "userId":""});
        merge_cached_user_info(
            &mut info,
            &json!({"nickname":"old-name", "userId":"stable-id", "cookie":"never-copy"}),
        );
        assert_eq!(info["nickname"], "new-name");
        assert_eq!(info["userId"], "stable-id");
        assert!(info.get("cookie").is_none());
    }
    #[test]
    fn account_profile_reads_browser_avatar_and_labels_confirmed_membership() {
        let mut account = json!({});
        merge_user_info(
            &mut account,
            &json!({"data":{"member_type":"EXP_SVIP","vip88_new":true,"user_id":42}}),
        );
        merge_user_info(
            &mut account,
            &json!({"success":true,"data":{
                "nickname":" 测试用户 ",
                "avatarUri":"//image.quark.cn/o/uop/g/uop/avatar/fixture"
            }}),
        );
        assert_eq!(account["nickname"], "测试用户");
        assert_eq!(account["userId"], "42");
        assert_eq!(account["memberTier"], "88VIP");
        assert_eq!(
            avatar_url(&account["avatar"]).unwrap().as_str(),
            "https://image.quark.cn/o/uop/g/uop/avatar/fixture"
        );
        let status = account_state(&json!({"account": account}));
        assert_eq!(status["memberLabel"], "88VIP 会员");
        assert_eq!(status["avatar"], "");
        assert_eq!(member_label(&json!({"memberTier":"EXP_SVIP"})), "体验超级会员");
        assert_eq!(member_label(&json!({"memberTier":"NORMAL"})), "普通用户");
        assert_eq!(member_label(&json!({"memberTier":"UNKNOWN"})), "");
    }
    #[test]
    fn profile_avatar_keeps_urls_and_active_content_out_of_the_renderer() {
        assert_eq!(
            avatar_url(&json!("http://image.quark.cn/icon.png")).unwrap().as_str(),
            "https://image.quark.cn/icon.png"
        );
        for url in [
            "https://image.quark.cn.attacker.example/icon.png",
            "http://image.quark.cn:8080/icon.png",
            "http://attacker.example/icon.png",
            "https://name@image.quark.cn/icon.png",
            "https://image.quark.cn:8443/icon.png",
            "https://127.0.0.1/icon.png",
        ] {
            assert!(avatar_url(&json!(url)).is_none(), "expected rejection for {url}");
        }
        assert!(encode_avatar(b"<svg xmlns='http://www.w3.org/2000/svg' />").is_none());
        assert!(inline_avatar(&json!("data:image/svg+xml;base64,PHN2Zz4=")).is_none());
        let oversized = vec![0; MAX_AVATAR_BYTES + 1];
        assert!(encode_avatar(&oversized).is_none());
        let image = encode_avatar(b"\x89PNG\r\n\x1a\n").unwrap();
        let status = account_state(&json!({
            "account":{"avatar":image,"avatarSource":"https://image.quark.cn/icon.png"}
        }));
        assert_eq!(status["avatar"], image);
        assert!(status.get("avatarSource").is_none());
    }
    #[test]
    fn non_positive_expires_never_becomes_eternal_cookie() {
        assert_eq!(millis(&json!(0)), Some(0));
        assert_eq!(millis(&json!(-1)), Some(0));
        assert_eq!(millis(&Value::Null), None);
        let out = normalize_external(json!([
            {"name":"zero","value":"1","domain":"quark.cn","expires":0},
            {"name":"neg","value":"2","domain":"quark.cn","expires":-1},
            {"name":"session","value":"3","domain":"quark.cn","expires":null},
            {"name":"future","value":"4","domain":"quark.cn","expires":now_ms()/1000+60}
        ]))
        .unwrap();
        let names: Vec<_> = out
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["session", "future"]);
        // Stored cookies with expires <= 0 are also rejected when building headers.
        let stored = json!({"cookies":[
            {"name":"stale0","value":"1","domain":"quark.cn","path":"/","expires":0},
            {"name":"staleneg","value":"2","domain":"quark.cn","path":"/","expires":-100},
            {"name":"valid","value":"3","domain":"quark.cn","path":"/","expires":null}
        ]});
        assert_eq!(cookie_header(&stored), "valid=3");
    }
    #[test]
    fn ai_beta_defaults_off_and_view_sort_settings_are_whitelisted() {
        let defaults = settings(&json!({}));
        assert_eq!(defaults["aiBetaEnabled"], false);
        assert_eq!(defaults["serverOptIn"], false);
        assert_eq!(defaults["serverPrompted"], false);
        assert_eq!(defaults["viewMode"], "list");
        assert_eq!(defaults["sortBy"], "file_type:asc,updated_at:desc");
        assert_eq!(defaults["tutorialSeen"], false);
        let patched = merge_settings(
            defaults.clone(),
            json!({
                "aiBetaEnabled": true,
                "serverOptIn": true,
                "serverPrompted": true,
                "tutorialSeen": true,
                "viewMode": "grid",
                "sortBy": "file_type:asc,file_name:asc"
            }),
        );
        assert_eq!(patched["aiBetaEnabled"], true);
        assert_eq!(patched["serverOptIn"], true);
        assert_eq!(patched["serverPrompted"], true);
        assert_eq!(patched["tutorialSeen"], true);
        assert_eq!(patched["viewMode"], "grid");
        assert_eq!(patched["sortBy"], "file_type:asc,file_name:asc");
        let rejected = merge_settings(
            patched.clone(),
            json!({
                "aiBetaEnabled": "yes",
                "serverOptIn": "yes",
                "serverPrompted": 1,
                "tutorialSeen": "yes",
                "viewMode": "evil",
                "sortBy": "invalid:desc"
            }),
        );
        assert_eq!(rejected, patched);
    }
    #[test]
    fn member_tier_classification_is_strictly_allowlisted_and_zero_pii() {
        assert_eq!(
            classify_member_tier(&json!({"data":{"member_type":"EXP_SVIP","member_status":{"SUPER_VIP":"MONTH_SUBSCRIBE_CANCEL"}}})),
            Some("EXP_SVIP")
        );
        assert_eq!(
            classify_member_tier(&json!({"data":{"member_type":"SUPER_VIP"}})),
            Some("SUPER_VIP")
        );
        assert_eq!(
            classify_member_tier(&json!({"data":{"member_type":"VIP","subscribe_pay_channel_map":{"VIP":"88VIP_TAOBAO"}}})),
            Some("88VIP")
        );
        assert_eq!(
            classify_member_tier(&json!({
                "data": {
                    "member_type": "EXP_VIP",
                    "identity": [{"user_identity_type": 4, "extra": {"vip88_new": true}}]
                }
            })),
            Some("88VIP")
        );
        assert_eq!(
            classify_member_tier(&json!({
                "data": {
                    "member_type": "NORMAL",
                    "identity": [{"user_identity_type": 4}]
                }
            })),
            Some("88VIP")
        );
        assert_eq!(
            classify_member_tier(&json!({
                "data": {
                    "member_type": "EXP_VIP",
                    "identity": [{"user_identity_type": 5, "extra": {"vip88_new": true}}]
                }
            })),
            Some("EXP_VIP")
        );
        assert_eq!(
            classify_member_tier(&json!({
                "data": {
                    "member_type": "SUPER_VIP",
                    "identity": [{"user_identity_type": 4}]
                }
            })),
            Some("SUPER_VIP")
        );
        assert_eq!(
            classify_member_tier(&json!({
                "data": {
                    "member_type": "Z_VIP",
                    "identity": [{"user_identity_type": 4}]
                }
            })),
            Some("Z_VIP")
        );
        assert_eq!(
            classify_member_tier(&json!({"data":{"member_type":"NORMAL"}})),
            Some("NORMAL")
        );
        assert_eq!(
            classify_member_tier(&json!({"data":{"member_type":"secret_user_123"}})),
            None
        );
    }
    #[test]
    fn merge_set_cookie_reports_unchanged_without_rewriting() {
        let mut doc = json!({"cookies":[]});
        assert!(merge_set_cookie(
            &mut doc,
            &["a=one; Domain=.quark.cn; Path=/".into()],
            "/1/clouddrive/config",
        ));
        assert!(!merge_set_cookie(
            &mut doc,
            &["a=one; Domain=.quark.cn; Path=/".into()],
            "/1/clouddrive/config",
        ));
        assert!(merge_set_cookie(
            &mut doc,
            &["a=two; Domain=.quark.cn; Path=/".into()],
            "/1/clouddrive/config",
        ));
    }
}
