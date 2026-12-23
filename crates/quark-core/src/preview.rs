//! In-process, revocable byte-range access to the signed-in user's own files.
//! Only a random handle leaves Rust. No disk cache, listening socket or transfer job.
use super::{features::Feature, Core, Error, Result};
use reqwest::{header, Url};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

const SEGMENT: u64 = 2 * 1024 * 1024;
const TEXT: u64 = 256 * 1024;
const IMAGE: u64 = 16 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(30 * 60);

pub(crate) struct Grant {
    token: String,
    generation: u64,
    fid: String,
    url: Mutex<Url>,
    mime: &'static str,
    size: u64,
    pub(super) feature: Feature,
    playlist: Option<Playlist>,
    touched: Mutex<Instant>,
    slots: Semaphore,
    active: super::features::Activity,
}

impl Grant {
    // Other in-flight segments hold an Arc while a video is playing. They must
    // not prevent this access from renewing the inactivity deadline.
    fn active_at(&self, renew: bool) -> bool {
        let mut touched = self.touched.lock().unwrap_or_else(|e| e.into_inner());
        if touched.elapsed() >= IDLE {
            return false;
        }
        if renew {
            *touched = Instant::now();
        }
        true
    }
    pub(super) fn revoke(&self) {
        self.active.cancel();
    }
}
fn bad() -> Error {
    Error::new("PREVIEW", "文件暂时无法预览，请尝试下载原文件")
}
fn gone() -> Error {
    Error::new("ABORTED", "预览已关闭，请重新打开")
}
fn format(name: &str) -> Option<(Feature, &'static str)> {
    let mime = match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "pdf" | "doc" | "docx" | "ppt" | "pptx" | "xls" | "xlsx" => "application/x-quark-pages",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "ogg" | "oga" => "audio/ogg",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "txt" | "log" | "md" | "json" | "csv" | "srt" | "vtt" | "lrc" => "text/plain",
        _ => return None,
    };
    Some((
        if mime.starts_with("image/") {
            Feature::Images
        } else if mime == "application/x-quark-pages" {
            Feature::Documents
        } else if mime == "text/plain" {
            Feature::Text
        } else {
            Feature::Media
        },
        mime,
    ))
}

fn is_subtitle(name: &str) -> bool {
    matches!(
        name.rsplit_once('.')
            .map(|(_, v)| v.to_ascii_lowercase())
            .as_deref(),
        Some("srt" | "vtt")
    )
}

fn page_type(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

fn validated_url(raw: &str) -> Result<Url> {
    let url = Url::parse(raw).map_err(|_| bad())?;
    let host = url.host_str().ok_or_else(bad)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || ![".quark.cn", ".uc.cn", ".aliyuncs.com"]
            .iter()
            .any(|suffix| host.ends_with(suffix))
    {
        return Err(bad());
    }
    Ok(url)
}

fn range(header: Option<&str>, size: u64, cap: u64) -> Option<(u64, u64)> {
    let last = size.checked_sub(1)?;
    let (start, end) = match header {
        None => (0, last),
        Some(s) => {
            let (a, b) = s.trim().strip_prefix("bytes=")?.split_once('-')?;
            if a.is_empty() {
                let n = b.parse::<u64>().ok()?;
                if n == 0 {
                    return None;
                }
                (size.saturating_sub(n.min(cap)), last)
            } else {
                (
                    a.parse::<u64>().ok()?,
                    if b.is_empty() {
                        last
                    } else {
                        last.min(b.parse::<u64>().ok()?)
                    },
                )
            }
        }
    };
    (start <= end).then_some((start, end.min(start.saturating_add(cap - 1))))
}

pub struct Part {
    pub status: u16,
    pub mime: &'static str,
    pub accept_ranges: bool,
    pub content_range: Option<String>,
    pub length: u64,
    pub bytes: Vec<u8>,
}
impl Part {
    pub fn error(status: u16) -> Self {
        Self {
            status,
            mime: "text/plain",
            accept_ranges: false,
            content_range: None,
            length: 0,
            bytes: vec![],
        }
    }
}

impl Core {
    async fn preview_source(&self, fid: &str, generation: u64) -> Result<Value> {
        let answer = self
            .post_in_session(
                generation,
                "/1/clouddrive/file/download",
                json!({"fids":[fid],"support_error_code":["41060"]}),
            )
            .await?;
        let list = answer["data"]
            .as_array()
            .or_else(|| answer["data"]["list"].as_array())
            .ok_or_else(bad)?;
        list.iter()
            .find(|r| r["fid"] == fid || (list.len() == 1 && r["fid"].is_null()))
            .cloned()
            .ok_or_else(bad)
    }

    pub(crate) async fn preview_open(&self, p: Value) -> Result<Value> {
        let fid = p["fid"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .ok_or_else(bad)?;
        let (feature, mime) = format(p["name"].as_str().unwrap_or("")).ok_or_else(bad)?;
        let feature = if p["subtitle"] == true && p["name"].as_str().is_some_and(is_subtitle) {
            Feature::Subtitles
        } else {
            feature
        };
        let generation = self.session_generation();
        self.run_feature(feature,async {
            self.account_key().ok_or_else(||Error::new("NEED_LOGIN","请先登录夸克网盘"))?;
            if matches!(feature,Feature::Documents){
                return self.document_pages(fid,generation).await;
            }
            if mime.starts_with("video/") {
                return self.start_video(fid,generation,&p).await;
            }
            let rec=self.preview_source(fid,generation).await?;
            let url=validated_url(rec["download_url"].as_str().or_else(||rec["url"].as_str()).unwrap_or(""))?;
            if let Some(name)=rec["file_name"].as_str().or_else(||rec["name"].as_str()).filter(|n|!n.is_empty()){
                if matches!(feature,Feature::Subtitles) && !is_subtitle(name){return Err(bad());}
                if format(name).map(|(_,m)|m)!=Some(mime) { return Err(bad()); }
            }
            let size=rec["size"].as_u64().or_else(||rec["size"].as_str()?.parse().ok()).or_else(||p["size"].as_u64()).filter(|n|*n>0).ok_or_else(bad)?;
            if matches!(feature,Feature::Images) && size>IMAGE{return Err(Error::new("PREVIEW_SIZE","图片超过 16 MiB，请下载后查看"));}
            let token=uuid::Uuid::new_v4().simple().to_string();
            let grant=Arc::new(Grant{token:token.clone(),playlist:None,generation,fid:fid.to_owned(),url:Mutex::new(url),mime,size,feature,touched:Mutex::new(Instant::now()),slots:Semaphore::new(3),active:Default::default()});
            if matches!(feature,Feature::Subtitles){
                if size>2*1024*1024{return Err(Error::new("PREVIEW_SIZE","请选择小于 2 MiB 的字幕文件"));}
                let data=self.fetch_part(&grant,0,size-1).await?;
                use base64::Engine;
                return Ok(json!({"mime":mime,"encoded":base64::engine::general_purpose::STANDARD.encode(data)}));
            }
            if matches!(feature,Feature::Text){
                let data=self.fetch_part(&grant,0,size.min(TEXT)-1).await?;
                let txt=match std::str::from_utf8(&data){
                    Ok(v)=>v,Err(e) if size>TEXT && e.error_len().is_none()=>std::str::from_utf8(&data[..e.valid_up_to()]).map_err(|_| bad())?,
                    _=>return Err(Error::new("PREVIEW","目前仅支持 UTF-8 文本，请下载原文件查看")),
                };
                if txt.contains('\0'){return Err(bad());}
                return Ok(json!({"mime":mime,"text":txt.trim_start_matches('\u{feff}'),"truncated":size>TEXT}));
            }
            self.publish(grant)?;
            Ok(json!({"ticket":token,"mime":mime,"size":size}))
        }).await
    }

    pub(crate) fn preview_close(&self, p: Value) -> Result<Value> {
        self.lock_state().previews.retain(|g| {
            if p["ticket"] == g.token {
                g.revoke();
                false
            } else {
                true
            }
        });
        Ok(Value::Null)
    }

    async fn fetch_part(&self, g: &Grant, start: u64, end: u64) -> Result<Vec<u8>> {
        let mut url = g.url.lock().unwrap().clone();
        for attempt in 0..=1 {
            self.ensure_session(g.generation)?;
            let mut req = self
                .http_client()
                .get(url.clone())
                .timeout(Duration::from_secs(30))
                .header(header::REFERER, "https://pan.quark.cn/")
                .header(header::ACCEPT_ENCODING, "identity")
                .header(header::RANGE, format!("bytes={start}-{end}"));
            if url.host_str().is_some_and(|s| s.ends_with(".quark.cn")) {
                let cookie = self.cookie_header_for_url(&url);
                self.ensure_session(g.generation)?;
                if !cookie.is_empty() {
                    let mut value = header::HeaderValue::from_str(&cookie).map_err(|_| bad())?;
                    value.set_sensitive(true);
                    req = req.header(header::COOKIE, value);
                }
            }
            let mut res = req.send().await.map_err(|_| bad())?;
            let length = end - start + 1;
            match res.status().as_u16() {
                206 if res
                    .headers()
                    .get(header::CONTENT_RANGE)
                    .and_then(|h| h.to_str().ok())
                    == Some(&format!("bytes {start}-{end}/{}", g.size)) => {}
                200 if start == 0 && length == g.size => {}
                401 | 403 if attempt == 0 => {
                    let current = g.url.lock().unwrap().clone();
                    if current != url {
                        url = current;
                        continue;
                    }
                    let rec = self.preview_source(&g.fid, g.generation).await?;
                    let refreshed = validated_url(
                        rec["download_url"]
                            .as_str()
                            .or_else(|| rec["url"].as_str())
                            .unwrap_or(""),
                    )?;
                    *g.url.lock().unwrap() = refreshed.clone();
                    url = refreshed;
                    continue;
                }
                _ => return Err(bad()),
            }
            if res.content_length().is_some_and(|n| n != length) {
                return Err(bad());
            }
            let mut data = Vec::with_capacity(length as usize);
            while let Some(chunk) = res.chunk().await.map_err(|_| bad())? {
                if data.len() + chunk.len() > length as usize {
                    return Err(bad());
                }
                data.extend_from_slice(&chunk);
            }
            self.ensure_session(g.generation)?;
            return if data.len() == length as usize {
                Ok(data)
            } else {
                Err(bad())
            };
        }
        Err(bad())
    }

    pub async fn preview_part(&self, id: &str, header: Option<&str>, head: bool) -> Part {
        let (id, resource) = id.split_once('/').unwrap_or((id, ""));
        let grant = {
            let state = self.lock_state();
            let Some(g) = state
                .previews
                .iter()
                .find(|g| g.token == id && g.active_at(true))
            else {
                return Part::error(404);
            };
            g.clone()
        };
        let g = &*grant;
        let output = g
            .active
            .run(self.run_feature(g.feature, async {
                self.ensure_session(g.generation)?;
                if let Some(hls) = &g.playlist {
                    let _slot = g.slots.acquire().await.map_err(|_| gone())?;
                    let (mime, bytes) = if matches!(g.feature, Feature::Documents) {
                        let url = hls
                            .parts
                            .get(resource.parse::<usize>().map_err(|_| bad())?)
                            .ok_or_else(bad)?;
                        let data = self
                            .media_bytes(url, g.generation, 12 * 1024 * 1024)
                            .await?;
                        (page_type(&data).ok_or_else(bad)?, data)
                    } else if resource == "play.m3u8" {
                        (g.mime, hls.local.clone())
                    } else {
                        let url = hls
                            .parts
                            .get(resource.parse::<usize>().map_err(|_| bad())?)
                            .ok_or_else(bad)?;
                        let body = self
                            .media_bytes(url, g.generation, 24 * 1024 * 1024)
                            .await?;
                        let kind = if body.first() == Some(&0x47) {
                            "video/mp2t"
                        } else {
                            "video/mp4"
                        };
                        (kind, body)
                    };
                    return Ok(Part {
                        status: 200,
                        mime,
                        accept_ranges: false,
                        length: bytes.len() as u64,
                        content_range: None,
                        bytes: if head { vec![] } else { bytes },
                    });
                }
                if !resource.is_empty() {
                    return Err(bad());
                }
                let cap = if head {
                    g.size
                } else if matches!(g.feature, Feature::Images) || header.is_none() {
                    IMAGE
                } else {
                    SEGMENT
                };
                let Some((start, end)) = range(header, g.size, cap) else {
                    return Ok(Part {
                        content_range: Some(format!("bytes */{}", g.size)),
                        ..Part::error(416)
                    });
                };
                let _slot = g.slots.acquire().await.map_err(|_| gone())?;
                let bytes = if head {
                    vec![]
                } else {
                    self.fetch_part(g, start, end).await?
                };
                let partial = header.is_some();
                Ok(Part {
                    status: if partial { 206 } else { 200 },
                    mime: g.mime,
                    accept_ranges: true,
                    content_range: partial.then(|| format!("bytes {start}-{end}/{}", g.size)),
                    length: end - start + 1,
                    bytes,
                })
            }))
            .await;
        output.unwrap_or_else(|e| Part::error(if e.code == "PREVIEW" { 502 } else { 410 }))
    }
}

struct Playlist {
    local: Vec<u8>,
    parts: Vec<Url>,
}
fn playlist(base: &Url, body: &str) -> Result<Playlist> {
    // Regenerate every URI. Never return remote URLs, keys or arbitrary tags to the UI.
    let mut local = String::from("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-PLAYLIST-TYPE:VOD\n");
    let mut parts = Vec::new();
    let mut duration = false;
    let mut has_segment = false;
    if body.lines().next().map(str::trim) != Some("#EXTM3U") {
        return Err(bad());
    }
    for line in body.lines().map(str::trim).filter(|l| !l.is_empty()) {
        if let Some(v) = line.strip_prefix("#EXTINF:") {
            let n = v
                .split(',')
                .next()
                .unwrap_or("")
                .parse::<f64>()
                .map_err(|_| bad())?;
            if duration || !(0.0..=1200.).contains(&n) || n == 0.0 {
                return Err(bad());
            }
            duration = true;
            local.push_str(&format!("#EXTINF:{n},\n"));
        } else if let Some(v) = line.strip_prefix("#EXT-X-TARGETDURATION:") {
            let n = v.parse::<u32>().map_err(|_| bad())?;
            local.push_str(&format!("#EXT-X-TARGETDURATION:{n}\n"));
        } else if let Some(v) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            let n = v.parse::<u64>().map_err(|_| bad())?;
            local.push_str(&format!("#EXT-X-MEDIA-SEQUENCE:{n}\n"));
        } else if line == "#EXT-X-DISCONTINUITY" {
            local.push_str("#EXT-X-DISCONTINUITY\n");
        } else if line.starts_with("#EXT-X-KEY:")
            || line.starts_with("#EXT-X-BYTERANGE:")
            || line.starts_with("#EXT-X-STREAM-INF:")
            || line.starts_with("#EXT-X-SESSION-KEY:")
            || line.starts_with("#EXT-X-I-FRAME-STREAM-INF:")
            || (line.starts_with("#EXT-X-MAP:") && line.contains("BYTERANGE="))
        {
            return Err(bad());
        } else {
            let init = line.starts_with("#EXT-X-MAP:");
            if line.starts_with('#') && !init {
                continue;
            }
            let uri = if init {
                line.split("URI=\"")
                    .nth(1)
                    .and_then(|s| s.split('"').next())
                    .ok_or_else(bad)?
            } else if duration {
                duration = false;
                has_segment = true;
                line
            } else {
                return Err(bad());
            };
            if uri.is_empty() || parts.len() >= 30000 {
                return Err(bad());
            }
            let url = base.join(uri).map_err(|_| bad())?;
            parts.push(validated_url(url.as_str())?);
            let id = parts.len() - 1;
            if init {
                local.push_str(&format!("#EXT-X-MAP:URI=\"{id}\"\n"));
            } else {
                local.push_str(&format!("{id}\n"));
            }
        }
    }
    if !has_segment || duration {
        return Err(bad());
    }
    local.push_str("#EXT-X-ENDLIST\n");
    Ok(Playlist {
        local: local.into_bytes(),
        parts,
    })
}

fn playable_url(row: &Value) -> Option<Url> {
    if row["accessable"] != true
        || row["trans_status"] != "success"
        || row["video_info"]["format"] != "m3u8"
    {
        return None;
    }
    validated_url(row["video_info"]["url"].as_str()?).ok()
}

fn choices(data: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = vec![];
    for row in data["video_list"].as_array().into_iter().flatten().take(24) {
        let code = row["resolution"].as_str().unwrap_or("");
        if code.is_empty()
            || code.len() > 20
            || !code.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            continue;
        }
        let info = &row["video_info"];
        let allowed = row["accessable"] == true;
        let playable = playable_url(row).is_some();
        let member = match row["member_right"]
            .as_str()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "svip" => "SVIP",
            "vip" => "VIP",
            "normal" => "普通",
            "88vip" => "88VIP",
            _ => "会员",
        };
        let reason = if playable {
            ""
        } else if !row["accessable"].is_boolean() {
            "权益待确认"
        } else if !allowed && member != "普通" {
            "需相应权益"
        } else if !allowed {
            "当前不可用"
        } else if matches!(
            row["trans_status"].as_str(),
            Some("failed" | "fail" | "error")
        ) {
            "转码失败"
        } else if row["trans_status"] != "success" {
            "转码中"
        } else {
            "格式暂不支持"
        };
        let option = json!({"code":code,"enabled":playable,"member":member,"height":info["height"].as_u64(),
            "reason":reason});
        if let Some(existing) = out.iter_mut().find(|v| v["code"] == code) {
            if playable && existing["enabled"] != true {
                *existing = option;
            }
        } else {
            out.push(option);
        }
    }
    out
}
impl Core {
    async fn media_bytes(&self, url: &Url, generation: u64, limit: usize) -> Result<Vec<u8>> {
        self.ensure_session(generation)?;
        let mut req = self
            .http_client()
            .get(url.clone())
            .timeout(Duration::from_secs(30))
            .header(header::REFERER, "https://pan.quark.cn/")
            .header(header::ACCEPT_ENCODING, "identity");
        if url.host_str().is_some_and(|s| s.ends_with(".quark.cn")) {
            let cookie = self.cookie_header_for_url(url);
            self.ensure_session(generation)?;
            if !cookie.is_empty() {
                let mut val = header::HeaderValue::from_str(&cookie).map_err(|_| bad())?;
                val.set_sensitive(true);
                req = req.header(header::COOKIE, val);
            }
        }
        let mut response = req.send().await.map_err(|_| bad())?;
        if response.status() != 200 || response.content_length().is_some_and(|n| n > limit as u64) {
            return Err(bad());
        }
        let mut out = vec![];
        while let Some(b) = response.chunk().await.map_err(|_| bad())? {
            if out.len() + b.len() > limit {
                return Err(bad());
            }
            out.extend_from_slice(&b);
        }
        self.ensure_session(generation)?;
        Ok(out)
    }

    pub(crate) async fn small_digest(&self, generation: u64, fid: &str) -> Result<Value> {
        use sha2::{Digest, Sha256};
        let rec = self.preview_source(fid, generation).await?;
        let size = super::files::number(&rec["size"], -1);
        if !(1..=4 * 1024 * 1024).contains(&size) {
            return Err(Error::new("PREVIEW_SIZE", "仅支持核对 4 MiB 以内的小文件"));
        }
        let size = size as u64;
        let g = Grant {
            token: String::new(),
            generation,
            fid: fid.to_owned(),
            url: Mutex::new(validated_url(rec["download_url"].as_str().unwrap_or(""))?),
            mime: "application/octet-stream",
            size,
            feature: Feature::Duplicates,
            playlist: None,
            touched: Mutex::new(Instant::now()),
            slots: Semaphore::new(1),
            active: Default::default(),
        };
        let data = self.fetch_part(&g, 0, size - 1).await?;
        Ok(json!({"sha256":hex::encode(Sha256::digest(data)),"size":size}))
    }

    async fn document_pages(&self, fid: &str, generation: u64) -> Result<Value> {
        let env = self
            .post_in_session(
                generation,
                "/1/clouddrive/doc/preview_image",
                json!({"fetch_page_img_cnt":50,"fid":fid}),
            )
            .await?;
        let data = &env["data"];
        let pending = data["trans_status"] == "RUNNING";
        let parts = data["page_images"]
            .as_array()
            .into_iter()
            .flatten()
            .take(50)
            .map(|p| validated_url(p["img_url"].as_str().unwrap_or("")))
            .collect::<Result<Vec<_>>>()?;
        if parts.is_empty() {
            return Err(Error::new(
                "PREVIEW",
                if pending {
                    "文档正在转换，请稍后重新加载"
                } else {
                    "官方暂未提供可读页面，请检查文件格式、加密状态或账号权限"
                },
            ));
        }
        let pages = parts.len();
        let token = uuid::Uuid::new_v4().simple().to_string();
        self.publish(Arc::new(Grant {
            token: token.clone(),
            generation,
            fid: fid.into(),
            url: Mutex::new(parts[0].clone()),
            mime: "application/x-quark-pages",
            size: 0,
            feature: Feature::Documents,
            playlist: Some(Playlist {
                local: vec![],
                parts,
            }),
            touched: Mutex::new(Instant::now()),
            slots: Semaphore::new(2),
            active: Default::default(),
        }))?;
        Ok(
            json!({"ticket":token,"mime":"application/x-quark-pages","pages":pages,"pending":pending}),
        )
    }

    async fn start_video(&self, fid: &str, generation: u64, p: &Value) -> Result<Value> {
        let env=self.post_in_session(generation,"/1/clouddrive/file/v2/play",
            json!({"fid":fid,"resolutions":"low,normal,high,super,2k,4k,origin","supports":"fmp4"})).await?;
        let data = &env["data"];
        let options = choices(data);
        let requested = p["quality"].as_str().unwrap_or("");
        let Some(best) = options
            .iter()
            .filter(|v| v["enabled"] == true && (requested.is_empty() || v["code"] == requested))
            .max_by_key(|v| v["height"].as_u64().unwrap_or_default())
        else {
            return Ok(json!({"mime":"video/mp4","qualities":options,"unavailable":true}));
        };
        let url = data["video_list"]
            .as_array()
            .ok_or_else(bad)?
            .iter()
            .take(24)
            .filter(|row| row["resolution"] == best["code"])
            .find_map(playable_url)
            .ok_or_else(bad)?;
        let manifest = self.media_bytes(&url, generation, 4 * 1024 * 1024).await?;
        let hls = playlist(&url, std::str::from_utf8(&manifest).map_err(|_| bad())?)?;
        let token = uuid::Uuid::new_v4().simple().to_string();
        let grant = Arc::new(Grant {
            token: token.clone(),
            generation,
            fid: fid.to_owned(),
            url: Mutex::new(url),
            mime: "application/vnd.apple.mpegurl",
            size: 0,
            playlist: Some(hls),
            feature: Feature::Media,
            touched: Mutex::new(Instant::now()),
            slots: Semaphore::new(2),
            active: Default::default(),
        });
        self.publish(grant)?;
        Ok(
            json!({"ticket":token,"source":"hls","mime":"video/mp4","quality":best["code"],"qualities":options}),
        )
    }

    fn publish(&self, grant: Arc<Grant>) -> Result<()> {
        let mut state = self.lock_state();
        if grant.generation != state.session_generation
            || !grant
                .feature
                .enabled(&super::session::settings(&state.document))
        {
            return Err(gone());
        }
        state.previews.retain(|g| {
            let keep = g.active_at(false);
            if !keep {
                g.revoke();
            }
            keep
        });
        if state.previews.len() >= 4 {
            state.previews.remove(0).revoke();
        }
        state.previews.push(grant);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn seek_bounds_and_original_formats() {
        assert_eq!(range(Some("bytes=0-1"), 90, 10), Some((0, 1)));
        assert_eq!(range(Some("bytes=70-"), 90, 10), Some((70, 79)));
        assert_eq!(range(Some("bytes=-8"), 90, 10), Some((82, 89)));
        assert_eq!(range(Some("bytes=-50"), 90, 10), Some((80, 89)));
        assert_eq!(range(Some("bytes=89-999"), 90, 10), Some((89, 89)));
        for h in [
            "bytes=3-1",
            "bytes=90-",
            "bytes=0-1,3-9",
            "bytes=-0",
            "bytes=-",
            "items=1-2",
        ] {
            assert!(range(Some(h), 90, 10).is_none());
        }
        assert!(matches!(format("x.PDF"), Some((Feature::Documents, _))));
        assert!(matches!(format("x.docx"), Some((Feature::Documents, _))));
        for n in ["x.svg", "x.pdf.js", "x.html", "x.mp4.exe"] {
            assert!(format(n).is_none());
        }
        assert!(validated_url("https://a.drive.quark.cn/a").is_ok());
        for s in [
            "http://a.quark.cn",
            "https://quark.cn.example.org",
            "https://example.net",
            "file:///home",
            "https://127.0.0.1/",
        ] {
            assert!(validated_url(s).is_err());
        }
    }
    #[test]
    fn playlists_only_expose_local_indices() {
        let base = Url::parse("https://a.quark.cn/v/playlist.m3u8").unwrap();
        let hls = playlist(&base, "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-MAP:URI=\"init.mp4?signature=hidden\"\n#EXTINF:4,title\nvideo/segment.ts?token=hidden\n#EXT-X-ENDLIST").unwrap();
        let manifest = String::from_utf8(hls.local).unwrap();
        assert!(manifest.contains("#EXT-X-MAP:URI=\"0\""));
        assert!(manifest.contains("#EXTINF:4,\n1\n#EXT-X-ENDLIST"));
        assert!(!manifest.contains("hidden") && !manifest.contains("quark.cn"));
        assert_eq!(hls.parts[1].path(), "/v/video/segment.ts");
        for invalid in [
            "#EXTINF:4,\nhttps://other.example/s.ts",
            "#EXTINF:4,\n//127.0.0.1/s.ts",
            "#EXT-X-STREAM-INF:BANDWIDTH=1024\nanother.m3u8",
            "#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXTINF:4,\na.ts",
            "#EXT-X-MAP:URI=\"init.mp4\"",
            "#EXT-X-BYTERANGE:20@10\n#EXTINF:2,\na.ts",
            "#EXTINF:4,\n#EXTINF:4,\na.ts",
            "#EXTINF:NaN,\na.ts",
            "#EXTINF:4,",
        ] {
            assert!(playlist(&base, &format!("#EXTM3U\n{invalid}")).is_err());
        }
    }

    #[test]
    fn quality_requires_a_grant_and_finished_supported_format() {
        let info = json!({"format":"m3u8","url":"https://a.quark.cn/hidden","height":720});
        let data = json!({"video_list":[
            {"resolution":"high","member_right":"svip","accessable":false,"trans_status":"success","video_info":info},
            {"resolution":"origin","member_right":"vip","trans_status":"success","video_info":info},
            {"resolution":"super","accessable":true,"trans_status":"pending","video_info":info},
            {"resolution":"4k","accessable":true,"trans_status":"success","video_info":{"format":"mp4","url":"https://a.quark.cn/hidden"}},
            {"resolution":"normal","accessable":true,"trans_status":"success","video_info":info},
            {"resolution":"normal","accessable":false,"trans_status":"success","video_info":info}
        ]});
        let options = choices(&data);
        assert_eq!(options.len(), 5);
        assert_eq!(options[0]["member"], "SVIP");
        assert_eq!(options[1]["reason"], "权益待确认");
        assert_eq!(options[2]["reason"], "转码中");
        assert!(options[..4].iter().all(|q| q["enabled"] == false));
        assert_eq!(options[4]["enabled"], true);
        assert!(!json!(options).to_string().contains("hidden"));
    }

    #[tokio::test]
    async fn tickets_cannot_outlive_module_or_session() {
        let tmp = tempfile::tempdir().unwrap();
        let c = Core::open_no_proxy(tmp.path()).unwrap();
        let publish = || {
            let base = Url::parse("https://a.quark.cn/v.m3u8").unwrap();
            c.publish(Arc::new(Grant {
                token: "fixture".to_string(),
                generation: c.session_generation(),
                fid: "test".to_owned(),
                playlist: Some(playlist(&base, "#EXTM3U\n#EXTINF:2,\na.ts").unwrap()),
                url: Mutex::new(base),
                mime: "application/vnd.apple.mpegurl",
                size: 0,
                feature: Feature::Media,
                touched: Mutex::new(Instant::now()),
                slots: Semaphore::new(2),
                active: Default::default(),
            }))
            .unwrap();
        };
        for end in ["settings.set", "auth.logout"] {
            c.call("settings.set", json!({"mediaPlayback":true}))
                .await
                .unwrap();
            publish();
            let other_request = c.lock_state().previews[0].clone();
            *other_request.touched.lock().unwrap() = Instant::now() - Duration::from_secs(1200);
            assert_eq!(
                c.preview_part("fixture/play.m3u8", None, false)
                    .await
                    .status,
                200
            );
            assert!(other_request.touched.lock().unwrap().elapsed() < Duration::from_secs(10));
            *other_request.touched.lock().unwrap() = Instant::now() - IDLE;
            assert_eq!(c.preview_part("fixture/play.m3u8", None, false).await.status, 404);
            publish();
            c.call(end, json!({"mediaPlayback":false})).await.unwrap();
            assert_eq!(
                c.preview_part("fixture/play.m3u8", None, false)
                    .await
                    .status,
                404
            );
        }
    }

    #[tokio::test]
    async fn disabled_previews_require_no_login_or_network() {
        let tmp = tempfile::tempdir().unwrap();
        let c = Core::open_no_proxy(tmp.path()).unwrap();
        for name in ["v.mp4", "a.flac", "b.jpg", "r.txt"] {
            let e = c
                .call("preview.open", json!({"fid":"example","name":name}))
                .await
                .unwrap_err();
            assert_eq!(e.code, "FEATURE_DISABLED");
        }
        assert_eq!(
            c.call("fs.category", json!({"cat":"video"}))
                .await
                .unwrap_err()
                .code,
            "FEATURE_DISABLED"
        );
        assert_eq!(c.preview_part("unknown", None, false).await.status, 404);
    }

    #[tokio::test]
    async fn fetch_part_writes_back_refreshed_url_to_grant() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            sync::atomic::{AtomicUsize, Ordering},
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let old_hits = Arc::new(AtomicUsize::new(0));
        let new_hits = Arc::new(AtomicUsize::new(0));
        let old_c = old_hits.clone();
        let new_c = new_hits.clone();
        let srv = std::thread::spawn(move || {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept() else { break };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                if first_line.contains("/expired") {
                    old_c.fetch_add(1, Ordering::SeqCst);
                    let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                } else {
                    new_c.fetch_add(1, Ordering::SeqCst);
                    let _ = stream.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-3/8\r\nContent-Length: 4\r\nConnection: close\r\n\r\nabcd");
                }
            }
        });
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(tmp.path()).unwrap();
        let expired = Url::parse(&format!("http://{addr}/expired")).unwrap();
        let fresh = Url::parse(&format!("http://{addr}/fresh")).unwrap();
        let g = Grant {
            token: "t".into(),
            generation: core.session_generation(),
            fid: "f1".into(),
            url: Mutex::new(expired.clone()),
            mime: "audio/mpeg",
            size: 8,
            feature: Feature::Media,
            playlist: None,
            touched: Mutex::new(Instant::now()),
            slots: Semaphore::new(2),
            active: Default::default(),
        };
        // Simulate a concurrent worker updating g.url before retry; fetch_part reuses updated g.url
        let g = Arc::new(g);
        let g_bg = g.clone();
        let fresh_bg = fresh.clone();
        let updater = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            *g_bg.url.lock().unwrap() = fresh_bg;
        });
        updater.await.unwrap();
        let part1 = core.fetch_part(&g, 0, 3).await.unwrap();
        assert_eq!(part1, b"abcd");
        let part2 = core.fetch_part(&g, 0, 3).await.unwrap();
        assert_eq!(part2, b"abcd");
        assert_eq!(*g.url.lock().unwrap(), fresh);
        assert_eq!(old_hits.load(Ordering::SeqCst), 0);
        assert_eq!(new_hits.load(Ordering::SeqCst), 2);
        drop(srv);
    }
}
