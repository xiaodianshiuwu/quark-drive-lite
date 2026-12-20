#![cfg_attr(not(feature = "proprietary-engine"), allow(dead_code))]
pub(crate) use quark_core::Result;
use futures_util::stream::{self, StreamExt};
use quark_core::{Core, Error};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub(crate) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(crate) fn err(code: &str, message: impl Into<String>) -> Error {
    Error::new(code, message.into())
}
pub(crate) fn io_kind_label(e: &std::io::Error) -> &'static str {
    use std::io::ErrorKind;
    #[cfg(unix)]
    if let Some(raw) = e.raw_os_error() {
        match raw {
            libc::EXDEV => return "CrossesDevices",
            libc::ENOSPC => return "StorageFull",
            libc::EBUSY | libc::ETXTBSY => return "ResourceBusy",
            libc::ENAMETOOLONG => return "InvalidFilename",
            libc::EROFS => return "ReadOnlyFilesystem",
            _ => {}
        }
    }
    #[cfg(windows)]
    if let Some(raw) = e.raw_os_error() {
        match raw {
            17 => return "CrossesDevices",
            39 | 112 => return "StorageFull",
            32 | 33 => return "ResourceBusy",
            123 | 206 => return "InvalidFilename",
            19 => return "ReadOnlyFilesystem",
            _ => {}
        }
    }
    match e.kind() {
        ErrorKind::NotFound => "NotFound",
        ErrorKind::PermissionDenied => "PermissionDenied",
        ErrorKind::AlreadyExists => "AlreadyExists",
        ErrorKind::TimedOut => "TimedOut",
        ErrorKind::Interrupted => "Interrupted",
        ErrorKind::WriteZero => "WriteZero",
        ErrorKind::Unsupported => "Unsupported",
        ErrorKind::InvalidInput | ErrorKind::InvalidData => "InvalidInput",
        _ => "Other",
    }
}

pub(crate) fn io_err(e: std::io::Error) -> Error {
    let raw_errno = e.raw_os_error();
    let kind = io_kind_label(&e);
    let msg = match kind {
        "StorageFull" => "本地磁盘空间不足，请清理空间后重试",
        "PermissionDenied" => "本地目录无写入权限，请更换保存目录或检查权限",
        "CrossesDevices" => "跨文件系统发布失败，请检查目标目录挂载状态",
        "ResourceBusy" => "目标文件正被其他程序占用，请稍后重试",
        "InvalidFilename" => "本地路径或文件名过长/非法，请缩短保存目录层级",
        "ReadOnlyFilesystem" => "目标磁盘处于只读状态，请更换保存目录",
        _ => "本地文件访问失败，请检查目录权限和磁盘空间",
    };
    let mut out = err("LOCAL_IO", msg).with_io_kind(kind);
    if let Some(code) = raw_errno {
        out = out.with_os_errno(code);
    }
    out
}
pub(crate) fn net_err(_: reqwest::Error) -> Error {
    err("NETWORK", "网络传输失败，请检查连接后重试")
}
pub(crate) fn check(token: &CancellationToken) -> Result<()> {
    if token.is_cancelled() {
        Err(err("ABORTED", "操作已停止"))
    } else {
        Ok(())
    }
}
pub(crate) async fn cancellable<T>(
    token: &CancellationToken,
    f: impl std::future::Future<Output = Result<T>>,
) -> Result<T> {
    tokio::select! { biased; _ = token.cancelled() => Err(err("ABORTED", "操作已停止")), result = f => result }
}

pub(crate) struct TransferRateLimiter {
    bps: u64,
    state: AsyncMutex<(std::time::Instant, f64)>,
}

impl TransferRateLimiter {
    pub(crate) fn new(bps: u64) -> Option<Arc<Self>> {
        (bps > 0).then(|| {
            Arc::new(Self {
                bps,
                state: AsyncMutex::new((std::time::Instant::now(), bps as f64)),
            })
        })
    }

    pub(crate) async fn acquire(&self, bytes: usize, token: &CancellationToken) -> Result<()> {
        if bytes == 0 || self.bps == 0 {
            return Ok(());
        }
        let mut remaining = bytes as f64;
        let max_burst = (self.bps as f64).max(1.0);
        while remaining > 0.0 {
            check(token)?;
            let step = remaining.min(max_burst);
            let wait = {
                let mut state = self.state.lock().await;
                let now = std::time::Instant::now();
                let elapsed = now.saturating_duration_since(state.0).as_secs_f64();
                state.0 = now;
                state.1 = (state.1 + elapsed * (self.bps as f64)).min(max_burst);
                if state.1 >= step {
                    state.1 -= step;
                    remaining -= step;
                    None
                } else {
                    let deficit = (step - state.1).max(1.0);
                    Some(std::time::Duration::from_secs_f64(
                        (deficit / (self.bps as f64)).clamp(0.005, 1.0),
                    ))
                }
            };
            if let Some(delay) = wait {
                cancellable(token, async {
                    tokio::time::sleep(delay).await;
                    Ok(())
                })
                .await?;
            }
        }
        Ok(())
    }
}

pub(crate) struct RunTelemetry {
    pub started_at: std::time::Instant,
    pub transferred_bytes: AtomicU64,
    pub peak_bps: AtomicU64,
    pub link_ms: AtomicU64,
    pub probe_ms: AtomicU64,
    download_probe_attempts: AtomicU64,
    download_probe_response_us: AtomicU64,
    pub transfer_ms: AtomicU64,
    download_protocols: AtomicU64,
    download_read_wait_us: AtomicU64,
    download_write_wait_us: AtomicU64,
    download_hash_work_us: AtomicU64,
    download_active_responses: AtomicU64,
    download_peak_responses: AtomicU64,
    download_response_us: AtomicU64,
    download_requests: AtomicU64,
    download_header_wait_us: AtomicU64,
    download_checkpoint_us: AtomicU64,
    download_resume_verify_ms: AtomicU64,
    download_resume_verified_bytes: AtomicU64,
    download_reserve_us: AtomicU64,
    download_first_byte_us: AtomicU64,
    peak_parallel: AtomicU64,
    upload_source_check_us: AtomicU64,
    upload_baseline_ms: AtomicU64,
    queue_depth: AtomicU64,
    queue_wait_ms: AtomicU64,
    queue_persist_us: AtomicU64,
    queue_persisted: AtomicU64,
    cdn_cache_flags: AtomicU64,
    stall_restarts: AtomicU64,
    cdn_node_switches: AtomicU64,
    upload_part_read_us: AtomicU64,
    upload_part_auth_us: AtomicU64,
    upload_put_us: AtomicU64,
    upload_put_requests: AtomicU64,
    upload_checkpoint_us: AtomicU64,
    upload_baseline_cache: AtomicU8,
    upload_recovery_retries: AtomicU32,
    pub hash_ms: AtomicU64,
    pub publish_ms: AtomicU64,
    pub chunk_size: AtomicU64,
    pub parallel: AtomicU64,
    pub min_parallel: AtomicU64,
    pub aimd_downshifts: AtomicU64,
    pub size_bytes: AtomicU64,
    pub part_retries: AtomicU64,
    pub link_refreshes: AtomicU64,
    pub http_status: AtomicU64,
    pub rapid_upload: AtomicBool,
    pub resumed: AtomicBool,
    pub rate_limited: bool,
    pub concurrency: u16,
    pub attempts: u32,
    pub meta: Mutex<(&'static str, &'static str)>,
    pub member_tier: Mutex<String>,
    pub cdn_host_class: Mutex<Option<String>>,
    pub io_kind: Mutex<Option<String>>,
    pub os_errno: Mutex<Option<i32>>,
    upstream_biz_code: Mutex<Option<i64>>,
    download_channel: Mutex<Option<&'static str>>,
    delivery_dfi: Mutex<Option<String>>,
    fallback_reason: Mutex<Option<String>>,
    token_ms: AtomicU64,
    http_412_count: AtomicU64,
    fast_ramp_hit: AtomicBool,
    coupon_used: AtomicBool,
    coupon_ratio_milli: AtomicU64,
}

pub(crate) struct ActiveDownloadResponse<'a> {
    active: &'a AtomicU64,
    response_us: &'a AtomicU64,
    started: std::time::Instant,
}

impl Drop for ActiveDownloadResponse<'_> {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::Relaxed);
        self.response_us
            .fetch_add(self.started.elapsed().as_micros() as u64, Ordering::Relaxed);
    }
}

impl RunTelemetry {
    pub(crate) fn new(attempts: u32, concurrency: u16, rate_limited: bool) -> Arc<Self> {
        Arc::new(Self {
            started_at: std::time::Instant::now(),
            transferred_bytes: AtomicU64::new(0),
            peak_bps: AtomicU64::new(0),
            link_ms: AtomicU64::new(0),
            probe_ms: AtomicU64::new(0),
            download_probe_attempts: AtomicU64::new(0),
            download_probe_response_us: AtomicU64::new(0),
            transfer_ms: AtomicU64::new(0),
            download_protocols: AtomicU64::new(0),
            download_read_wait_us: AtomicU64::new(0),
            download_write_wait_us: AtomicU64::new(0),
            download_hash_work_us: AtomicU64::new(0),
            download_active_responses: AtomicU64::new(0),
            download_peak_responses: AtomicU64::new(0),
            download_response_us: AtomicU64::new(0),
            download_requests: AtomicU64::new(0),
            download_header_wait_us: AtomicU64::new(0),
            download_checkpoint_us: AtomicU64::new(0),
            download_resume_verify_ms: AtomicU64::new(u64::MAX),
            download_resume_verified_bytes: AtomicU64::new(0),
            download_reserve_us: AtomicU64::new(0),
            download_first_byte_us: AtomicU64::new(u64::MAX),
            peak_parallel: AtomicU64::new(1),
            upload_source_check_us: AtomicU64::new(0),
            upload_baseline_ms: AtomicU64::new(u64::MAX),
            queue_depth: AtomicU64::new(0),
            queue_wait_ms: AtomicU64::new(0),
            queue_persist_us: AtomicU64::new(0),
            queue_persisted: AtomicU64::new(0),
            cdn_cache_flags: AtomicU64::new(0),
            stall_restarts: AtomicU64::new(0),
            cdn_node_switches: AtomicU64::new(0),
            upload_part_read_us: AtomicU64::new(0),
            upload_part_auth_us: AtomicU64::new(0),
            upload_put_us: AtomicU64::new(0),
            upload_put_requests: AtomicU64::new(0),
            upload_checkpoint_us: AtomicU64::new(0),
            upload_baseline_cache: AtomicU8::new(0),
            upload_recovery_retries: AtomicU32::new(0),
            hash_ms: AtomicU64::new(0),
            publish_ms: AtomicU64::new(0),
            chunk_size: AtomicU64::new(0),
            parallel: AtomicU64::new(1),
            min_parallel: AtomicU64::new(0),
            aimd_downshifts: AtomicU64::new(0),
            size_bytes: AtomicU64::new(0),
            part_retries: AtomicU64::new(0),
            link_refreshes: AtomicU64::new(0),
            http_status: AtomicU64::new(0),
            rapid_upload: AtomicBool::new(false),
            resumed: AtomicBool::new(false),
            rate_limited,
            concurrency,
            attempts,
            meta: Mutex::new(("unknown", "init")),
            member_tier: Mutex::new("UNKNOWN".into()),
            cdn_host_class: Mutex::new(None),
            io_kind: Mutex::new(None),
            os_errno: Mutex::new(None),
            upstream_biz_code: Mutex::new(None),
            download_channel: Mutex::new(None),
            delivery_dfi: Mutex::new(None),
            fallback_reason: Mutex::new(None),
            token_ms: AtomicU64::new(0),
            http_412_count: AtomicU64::new(0),
            fast_ramp_hit: AtomicBool::new(false),
            coupon_used: AtomicBool::new(false),
            coupon_ratio_milli: AtomicU64::new(0),
        })
    }
    pub(crate) fn set_download_channel(&self, channel: &'static str) {
        if let Ok(mut g) = self.download_channel.lock() {
            *g = Some(channel);
        }
    }
    pub(crate) fn set_delivery_dfi(&self, dfi: &str) {
        if dfi.is_empty() {
            return;
        }
        if let Ok(mut g) = self.delivery_dfi.lock() {
            *g = Some(dfi.to_string());
        }
    }
    pub(crate) fn set_fallback_reason(&self, reason: &str) {
        if reason.is_empty() {
            return;
        }
        if let Ok(mut g) = self.fallback_reason.lock() {
            *g = Some(reason.to_string());
        }
    }
    pub(crate) fn set_token_ms(&self, ms: u64) {
        self.token_ms.store(ms, Ordering::Relaxed);
    }
    pub(crate) fn inc_http_412(&self) {
        self.http_412_count.fetch_add(1, Ordering::Relaxed);
    }
    pub(crate) fn set_fast_ramp_hit(&self, hit: bool) {
        self.fast_ramp_hit.store(hit, Ordering::Relaxed);
    }
    #[cfg(test)]
    pub(crate) fn mark_fast_ramp_hit(&self) {
        self.set_fast_ramp_hit(true);
    }
    pub(crate) fn set_coupon_used(&self, used: bool, ratio: Option<f64>) {
        self.coupon_used.store(used, Ordering::Relaxed);
        if let Some(r) = ratio.filter(|v| v.is_finite() && *v > 0.0) {
            self.coupon_ratio_milli
                .store((r * 1000.0).round() as u64, Ordering::Relaxed);
        } else if !used {
            self.coupon_ratio_milli.store(0, Ordering::Relaxed);
        }
    }
    pub(crate) fn set_member_tier(&self, tier: &str) {
        if let Ok(mut g) = self.member_tier.lock() {
            *g = tier.to_string();
        }
    }
    pub(crate) fn set_cdn_host_class(&self, host_class: &str) {
        if host_class.is_empty() {
            return;
        }
        if let Ok(mut g) = self.cdn_host_class.lock() {
            *g = Some(host_class.to_string());
        }
    }
    pub(crate) fn record_cdn_cache(&self, status: &str) {
        let bit = match status {
            "HIT" => 1,
            "MISS" => 2,
            "BYPASS" => 4,
            _ => 0,
        };
        if bit != 0 {
            self.cdn_cache_flags.fetch_or(bit, Ordering::Relaxed);
        }
    }
    pub(crate) fn inc_stall_restart(&self) {
        self.stall_restarts.fetch_add(1, Ordering::Relaxed);
    }
    pub(crate) fn inc_cdn_node_switch(&self) {
        self.cdn_node_switches.fetch_add(1, Ordering::Relaxed);
    }
    pub(crate) fn set_io_kind(&self, kind: &str) {
        if let Ok(mut g) = self.io_kind.lock() {
            *g = Some(kind.to_string());
        }
    }
    pub(crate) fn set_os_errno(&self, errno: i32) {
        if let Ok(mut g) = self.os_errno.lock() {
            *g = Some(errno);
        }
    }
    pub(crate) fn add_link_ms(&self, ms: u64) {
        self.link_ms.fetch_add(ms, Ordering::Relaxed);
    }
    pub(crate) fn add_probe_ms(&self, ms: u64) {
        self.probe_ms.fetch_add(ms, Ordering::Relaxed);
    }
    #[cfg(feature = "proprietary-engine")]
    pub(crate) fn record_download_probe_request(&self, elapsed: std::time::Duration) {
        self.download_probe_attempts.fetch_add(1, Ordering::Relaxed);
        self.download_probe_response_us
            .fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
        self.add_probe_ms(elapsed.as_millis() as u64);
    }
    pub(crate) fn add_transfer_ms(&self, ms: u64) {
        self.transfer_ms.fetch_add(ms, Ordering::Relaxed);
    }
    pub(crate) fn download_response_started(&self) -> ActiveDownloadResponse<'_> {
        let opened = self.download_active_responses.fetch_add(1, Ordering::Relaxed) + 1;
        self.download_peak_responses.fetch_max(opened, Ordering::Relaxed);
        ActiveDownloadResponse {
            active: &self.download_active_responses,
            response_us: &self.download_response_us,
            started: std::time::Instant::now(),
        }
    }
    pub(crate) fn add_download_request_time(&self, elapsed: std::time::Duration) {
        self.download_requests.fetch_add(1, Ordering::Relaxed);
        self.download_header_wait_us
            .fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn add_download_checkpoint_time(&self, elapsed: std::time::Duration) {
        self.download_checkpoint_us
            .fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn record_download_resume_verification(&self, ms: u64, verified_bytes: u64) {
        self.download_resume_verify_ms.store(ms, Ordering::Relaxed);
        self.download_resume_verified_bytes.store(verified_bytes, Ordering::Relaxed);
    }
    pub(crate) fn add_download_reserve_time(&self, elapsed: std::time::Duration) {
        self.download_reserve_us.fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn observe_download_first_byte(&self) {
        self.download_first_byte_us.fetch_min(self.started_at.elapsed().as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn add_upload_source_check_time(&self, elapsed: std::time::Duration) {
        self.upload_source_check_us.fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn record_upload_baseline_time(&self, elapsed: std::time::Duration) {
        self.upload_baseline_ms.store(elapsed.as_millis() as u64, Ordering::Relaxed);
    }
    fn record_queue_dispatch(&self, depth: usize, wait_ms: u64) {
        self.queue_depth.store(depth as u64, Ordering::Relaxed);
        self.queue_wait_ms.store(wait_ms, Ordering::Relaxed);
    }
    fn record_queue_persistence(&self, elapsed: std::time::Duration, persisted: bool) {
        self.queue_persist_us.store(elapsed.as_micros() as u64, Ordering::Relaxed);
        self.queue_persisted.store(if persisted { 1 } else { 2 }, Ordering::Relaxed);
    }
    pub(crate) fn add_upload_part_read_time(&self, elapsed: std::time::Duration) {
        self.upload_part_read_us
            .fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn add_upload_part_auth_time(&self, elapsed: std::time::Duration) {
        self.upload_part_auth_us
            .fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn add_upload_put_time(&self, elapsed: std::time::Duration) {
        self.upload_put_requests.fetch_add(1, Ordering::Relaxed);
        self.upload_put_us
            .fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn add_upload_checkpoint_time(&self, elapsed: std::time::Duration) {
        self.upload_checkpoint_us
            .fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
    }
    pub(crate) fn set_upload_baseline_cache(&self, mode: u8) {
        self.upload_baseline_cache.store(mode, Ordering::Relaxed);
    }
    pub(crate) fn inc_upload_recovery_retries(&self) {
        self.upload_recovery_retries.fetch_add(1, Ordering::Relaxed);
    }
    pub(crate) fn add_download_body_metrics(
        &self,
        version: reqwest::Version,
        read_wait: std::time::Duration,
        write_wait: std::time::Duration,
        hash_work: std::time::Duration,
    ) {
        let flag = match version {
            reqwest::Version::HTTP_10 => 1,
            reqwest::Version::HTTP_11 => 2,
            reqwest::Version::HTTP_2 => 4,
            reqwest::Version::HTTP_3 => 8,
            _ => 16,
        };
        self.download_protocols.fetch_or(flag, Ordering::Relaxed);
        for (counter, elapsed) in [
            (&self.download_read_wait_us, read_wait),
            (&self.download_write_wait_us, write_wait),
            (&self.download_hash_work_us, hash_work),
        ] {
            counter.fetch_add(elapsed.as_micros() as u64, Ordering::Relaxed);
        }
    }
    pub(crate) fn add_publish_ms(&self, ms: u64) {
        self.publish_ms.fetch_add(ms, Ordering::Relaxed);
    }
    pub(crate) fn record_aimd_downshift(&self, next_parallel: usize) {
        self.aimd_downshifts.fetch_add(1, Ordering::Relaxed);
        let next = next_parallel as u64;
        let prev = self.min_parallel.load(Ordering::Relaxed);
        if prev == 0 || next < prev {
            self.min_parallel.store(next, Ordering::Relaxed);
        }
    }
    pub(crate) fn set_strategy(&self, s: &'static str) {
        if let Ok(mut m) = self.meta.lock() {
            m.0 = s;
        }
    }
    pub(crate) fn set_stage(&self, s: &'static str) {
        if let Ok(mut m) = self.meta.lock() {
            m.1 = s;
        }
    }
    pub(crate) fn set_size(&self, n: u64) {
        self.size_bytes.store(n, Ordering::Relaxed);
    }
    pub(crate) fn set_chunk_size(&self, n: u64) {
        self.chunk_size.store(n, Ordering::Relaxed);
    }
    pub(crate) fn set_parallel(&self, n: usize) {
        self.parallel.store(n as u64, Ordering::Relaxed);
        self.peak_parallel.fetch_max(n as u64, Ordering::Relaxed);
    }
    pub(crate) fn set_resumed(&self, v: bool) {
        self.resumed.store(v, Ordering::Relaxed);
    }
    pub(crate) fn set_rapid(&self, v: bool) {
        self.rapid_upload.store(v, Ordering::Relaxed);
    }
    pub(crate) fn add_hash_ms(&self, ms: u64) {
        self.hash_ms.fetch_add(ms, Ordering::Relaxed);
    }
    pub(crate) fn inc_retry(&self) {
        self.part_retries.fetch_add(1, Ordering::Relaxed);
    }
    pub(crate) fn inc_link_refresh(&self) {
        self.link_refreshes.fetch_add(1, Ordering::Relaxed);
    }
    pub(crate) fn set_http_status(&self, status: u16) {
        self.http_status.store(status as u64, Ordering::Relaxed);
    }
    pub(crate) fn add_wire_bytes(&self, n: u64) {
        if n > 0 {
            self.transferred_bytes.fetch_add(n, Ordering::Relaxed);
        }
    }
    pub(crate) fn update_peak_bps(&self, bps: u64) {
        if bps > 0 {
            self.peak_bps.fetch_max(bps, Ordering::Relaxed);
        }
    }
    pub(crate) fn to_sample(
        &self,
        kind: &str,
        outcome: &str,
        error_code: Option<&str>,
    ) -> Value {
        let dur_ms = self.started_at.elapsed().as_millis().max(1) as u64;
        let transferred = self.transferred_bytes.load(Ordering::Relaxed);
        let size = self.size_bytes.load(Ordering::Relaxed);
        let avg_bps = if transferred > 0 {
            transferred.saturating_mul(1000) / dur_ms
        } else {
            0
        };
        let peak_bps = self.peak_bps.load(Ordering::Relaxed).max(avg_bps);
        let (strategy, stage) = self.meta.lock().map(|m| *m).unwrap_or(("unknown", "unknown"));
        let io_kind = self.io_kind.lock().ok().and_then(|g| g.clone());
        let os_errno = self.os_errno.lock().ok().and_then(|g| *g);
        let biz_code = self.upstream_biz_code.lock().ok().and_then(|g| *g);
        let http = self.http_status.load(Ordering::Relaxed);
        let init_parallel = self.parallel.load(Ordering::Relaxed);
        let min_p = self.min_parallel.load(Ordering::Relaxed);
        let download_protocol = match self.download_protocols.load(Ordering::Relaxed) {
            0 => None,
            1 => Some("http/1.0"),
            2 => Some("http/1.1"),
            4 => Some("h2"),
            8 => Some("h3"),
            16 => Some("other"),
            _ => Some("mixed"),
        };
        let requests = self.download_requests.load(Ordering::Relaxed);
        let put_requests = self.upload_put_requests.load(Ordering::Relaxed);
        let member_tier = self
            .member_tier
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "UNKNOWN".into());
        let cdn_host_class = self.cdn_host_class.lock().ok().and_then(|g| g.clone());
        let cdn_cache_status = (kind == "download").then(|| match self.cdn_cache_flags.load(Ordering::Relaxed) {
            0 => "UNREPORTED",
            1 => "HIT",
            2 => "MISS",
            4 => "BYPASS",
            _ => "MIXED",
        });
        let download_channel = self.download_channel.lock().ok().and_then(|g| *g);
        let delivery_dfi = self.delivery_dfi.lock().ok().and_then(|g| g.clone());
        let fallback_reason = self.fallback_reason.lock().ok().and_then(|g| g.clone());
        let token_ms = self.token_ms.load(Ordering::Relaxed);
        let http_412_count = self.http_412_count.load(Ordering::Relaxed);
        let fast_ramp_hit = self.fast_ramp_hit.load(Ordering::Relaxed);
        let coupon_used = self.coupon_used.load(Ordering::Relaxed);
        let coupon_ratio_milli = self.coupon_ratio_milli.load(Ordering::Relaxed);
        let diag_extra = json!({
            "memberTier": member_tier,
            "cdnHostClass": (kind == "download").then_some(cdn_host_class).flatten(),
            "cdnCacheStatus": cdn_cache_status,
            "stallRestarts": (kind == "download").then(|| self.stall_restarts.load(Ordering::Relaxed)),
            "cdnNodeSwitches": (kind == "download").then(|| self.cdn_node_switches.load(Ordering::Relaxed)),
            "downloadChannel": (kind == "download").then_some(download_channel).flatten(),
            "deliveryDfi": (kind == "download").then_some(delivery_dfi).flatten(),
            "fallbackReason": (kind == "download").then_some(fallback_reason).flatten(),
            "tokenMs": (kind == "download" && token_ms > 0).then_some(token_ms),
            "http412Count": (kind == "download").then_some(http_412_count),
            "fastRampHit": (kind == "download" && download_channel == Some("fast")).then_some(fast_ramp_hit),
            "couponUsed": (kind == "download").then_some(coupon_used),
            "couponRatio": (kind == "download" && coupon_ratio_milli > 0)
                .then(|| (coupon_ratio_milli as f64) / 1000.0),
        });
        let first_byte = self.download_first_byte_us.load(Ordering::Relaxed);
        let probe_attempts = self.download_probe_attempts.load(Ordering::Relaxed);
        let resume_verify_ms = self.download_resume_verify_ms.load(Ordering::Relaxed);
        let persisted = self.queue_persisted.load(Ordering::Relaxed);
        let upload_baseline_ms = self.upload_baseline_ms.load(Ordering::Relaxed);
        let timing = json!({
            "downloadHttpVersion": download_protocol,
            "downloadReadWaitMs": download_protocol.map(|_| self.download_read_wait_us.load(Ordering::Relaxed) / 1000),
            "downloadWriteWaitMs": download_protocol.map(|_| self.download_write_wait_us.load(Ordering::Relaxed) / 1000),
            "downloadHashWorkMs": download_protocol.map(|_| self.download_hash_work_us.load(Ordering::Relaxed) / 1000),
            "downloadPeakResponses": download_protocol.map(|_| self.download_peak_responses.load(Ordering::Relaxed)),
            "downloadResponseWorkerMs": download_protocol.map(|_| self.download_response_us.load(Ordering::Relaxed) / 1000),
            "downloadRequests": (requests > 0).then_some(requests),
            "downloadHeaderWaitMs": (requests > 0).then(|| self.download_header_wait_us.load(Ordering::Relaxed) / 1000),
            "downloadProbeRetries": (probe_attempts > 0).then(|| probe_attempts - 1),
            "downloadProbeResponseMs": (probe_attempts > 0)
                .then(|| self.download_probe_response_us.load(Ordering::Relaxed) / 1000),
            "downloadCheckpointMs": download_protocol.map(|_| self.download_checkpoint_us.load(Ordering::Relaxed) / 1000),
            "downloadResumeVerifyMs": (resume_verify_ms != u64::MAX).then_some(resume_verify_ms),
            "downloadResumeVerifiedBytes": (resume_verify_ms != u64::MAX)
                .then(|| self.download_resume_verified_bytes.load(Ordering::Relaxed)),
            "downloadReserveMs": (kind == "download").then(|| self.download_reserve_us.load(Ordering::Relaxed) / 1000),
            "downloadFirstByteMs": (first_byte != u64::MAX).then_some(first_byte / 1000),
            "downloadPeakParallel": (kind == "download").then(|| self.peak_parallel.load(Ordering::Relaxed)),
            "queueDepth": self.queue_depth.load(Ordering::Relaxed),
            "queueWaitMs": self.queue_wait_ms.load(Ordering::Relaxed),
            "queuePersistMs": (persisted > 0).then(|| self.queue_persist_us.load(Ordering::Relaxed) / 1000),
            "queuePersisted": (persisted > 0).then_some(persisted == 1),
            "uploadSourceCheckMs": (kind == "upload").then(|| self.upload_source_check_us.load(Ordering::Relaxed) / 1000),
            "uploadBaselineMs": (upload_baseline_ms != u64::MAX).then_some(upload_baseline_ms),
            "uploadPartReadMs": (kind == "upload").then(|| self.upload_part_read_us.load(Ordering::Relaxed) / 1000),
            "uploadPartAuthMs": (kind == "upload").then(|| self.upload_part_auth_us.load(Ordering::Relaxed) / 1000),
            "uploadPutMs": (kind == "upload").then(|| self.upload_put_us.load(Ordering::Relaxed) / 1000),
            "uploadPutRequests": (kind == "upload").then_some(put_requests),
            "uploadCheckpointMs": (kind == "upload").then(|| self.upload_checkpoint_us.load(Ordering::Relaxed) / 1000),
            "uploadBaselineCache": (kind == "upload").then(|| self.upload_baseline_cache.load(Ordering::Relaxed)),
            "uploadRecoveryRetries": (kind == "upload").then(|| self.upload_recovery_retries.load(Ordering::Relaxed)),
        });
        let mut sample = json!({
            "ts": now() as i64,
            "kind": kind,
            "outcome": outcome,
            "sizeBytes": size,
            "transferredBytes": transferred,
            "durationMs": dur_ms,
            "linkMs": self.link_ms.load(Ordering::Relaxed),
            "probeMs": self.probe_ms.load(Ordering::Relaxed),
            "transferMs": self.transfer_ms.load(Ordering::Relaxed),
            "hashMs": self.hash_ms.load(Ordering::Relaxed),
            "publishMs": self.publish_ms.load(Ordering::Relaxed),
            "avgBps": avg_bps,
            "peakBps": peak_bps,
            "chunkSize": self.chunk_size.load(Ordering::Relaxed),
            "parallel": init_parallel,
            "minParallel": if min_p > 0 { min_p } else { init_parallel },
            "aimdDownshifts": self.aimd_downshifts.load(Ordering::Relaxed),
            "concurrency": self.concurrency,
            "strategy": strategy,
            "attempts": self.attempts,
            "partRetries": self.part_retries.load(Ordering::Relaxed),
            "linkRefreshes": self.link_refreshes.load(Ordering::Relaxed),
            "rapidUpload": self.rapid_upload.load(Ordering::Relaxed),
            "resumed": self.resumed.load(Ordering::Relaxed),
            "rateLimited": self.rate_limited,
            "errorCode": error_code,
            "bizCode": biz_code,
            "httpStatus": if (100..=599).contains(&http) { Some(http) } else { None },
            "stage": stage,
            "ioKind": io_kind,
            "osErrno": os_errno,
        });
        if let (Value::Object(sample), Value::Object(timing)) = (&mut sample, timing) {
            sample.extend(timing);
        }
        if let (Value::Object(sample), Value::Object(extra)) = (&mut sample, diag_extra) {
            sample.extend(extra);
        }
        sample
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ShareDownloadContext {
    pub pwd_id: String,
    pub stoken: String,
    pub share_fid_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passcode: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Task {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub size: u64,
    #[serde(default)]
    pub(crate) size_known: bool,
    pub transferred: u64,
    pub status: String,
    pub attempts: u32,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdir_fid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default)]
    pub speed: u64,
    #[serde(default = "unknown_eta")]
    pub eta: i64,
    #[serde(default)]
    pub checkpoint: Value,
    #[serde(default)]
    pub account_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_uid: Option<String>,
    #[serde(default)]
    pub rate_limit_bps: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_context: Option<ShareDownloadContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_pwd_id: Option<String>,
    #[serde(default)]
    pub was_share: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    /// None for standard/legacy tasks. "new" can be claimed exactly once,
    /// "pending" may already have been sent. A receipt allows link renewal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) self_delivery: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip)]
    pub sample: Option<(std::time::Instant, u64)>,
    #[serde(skip)]
    view_revision: u64,
    #[serde(skip)]
    persistence_warning: bool,
}
fn unknown_eta() -> i64 {
    -1
}
struct Active {
    token: CancellationToken,
    done: Arc<Notify>,
    kind: String,
    is_large_upload: bool,
    is_large_download: bool,
    tel: Arc<RunTelemetry>,
}
#[derive(Clone, Default)]
struct UploadPrepState {
    prep_id: u64,
    active: bool,
    phase: &'static str,
    done_dirs: usize,
    total_dirs: usize,
    total_files: usize,
}
struct UploadPrepGuard {
    inner: Arc<Inner>,
    prep_id: u64,
}
impl Drop for UploadPrepGuard {
    fn drop(&mut self) {
        if let Ok(mut prep) = self.inner.upload_prep.lock() {
            if prep.prep_id == self.prep_id {
                *prep = UploadPrepState::default();
            }
        }
    }
}

fn task_matches_account(t: &Task, current_key: Option<&str>, current_uid: Option<&str>) -> bool {
    let Some(cur_key) = current_key else {
        return false;
    };
    t.account_key.as_deref() == Some(cur_key)
        || (current_uid.is_some() && t.account_uid.as_deref() == current_uid)
}

struct WorkerCleanupGuard {
    manager: TransferManager,
    id: String,
    done: Arc<Notify>,
}

impl Drop for WorkerCleanupGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = self.manager.inner.active.lock() {
            active.remove(&self.id);
        }
        self.done.notify_waiters();
        self.manager.notify_scheduler();
    }
}
type TelemetryObserver = Arc<dyn Fn(Value) + Send + Sync>;
pub(crate) struct Inner {
    pub core: Core,
    tasks: Mutex<Vec<Task>>,
    active: Mutex<HashMap<String, Active>>,
    controls: AsyncMutex<()>,
    disk: Mutex<()>,
    path: PathBuf,
    checkpoint_dir: PathBuf,
    persist_seq: AtomicU64,
    persisted_seq: AtomicU64,
    pending_sidecar_cleanups: Mutex<Vec<(u64, String)>>,
    fresh_upload_dirs: Mutex<HashMap<(u64, String), HashSet<String>>>,
    next_prep_id: AtomicU64,
    upload_prep: Mutex<UploadPrepState>,
    started: AtomicBool,
    flusher_started: AtomicBool,
    wake: Arc<Notify>,
    flush_notify: Arc<Notify>,
    changed: Arc<Notify>,
    revision: AtomicU64,
    reset_revision: AtomicU64,
    last_progress_notify: AtomicU64,
    observer: Mutex<Option<TelemetryObserver>>,
    #[allow(dead_code)]
    pub(crate) engine: crate::engine::EngineState,
}
#[derive(Clone)]
pub struct TransferManager {
    pub(crate) inner: Arc<Inner>,
    expected_generation: Option<u64>,
}

pub(crate) fn atomic_json(path: &Path, value: &impl Serialize) -> Result<()> {
    use std::io::{BufWriter, Write};
    let parent = path
        .parent()
        .ok_or_else(|| err("INVALID_ARG", "无效的存储目录"))?;
    std::fs::create_dir_all(parent).map_err(io_err)?;
    let temporary = parent.join(format!(".qk-{}.tmp", Uuid::new_v4()));
    let write = (|| {
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut writer = BufWriter::with_capacity(64 * 1024, opts.open(&temporary).map_err(io_err)?);
            serde_json::to_writer(&mut writer, value).map_err(|error| {
                error.io_error_kind().map_or_else(
                    || err("LOCAL_IO", "任务进度序列化失败"),
                    |kind| io_err(std::io::Error::new(kind, error.to_string())),
                )
            })?;
            writer.flush().map_err(io_err)?;
            writer.get_ref().sync_all().map_err(io_err)?;
            // The writer and file must close before the Windows rename.
        }
        let mut last_err = None;
        for attempt in 0..5u64 {
            match std::fs::rename(&temporary, path) {
                Ok(()) => {
                    last_err = None;
                    break;
                }
                Err(e) => {
                    #[cfg(windows)]
                    let retryable = e.kind() == std::io::ErrorKind::PermissionDenied
                        || matches!(e.raw_os_error(), Some(5 | 32));
                    #[cfg(not(windows))]
                    let retryable = false;
                    if retryable && attempt < 4 {
                        last_err = Some(e);
                        std::thread::sleep(std::time::Duration::from_millis(15 * (attempt + 1)));
                        continue;
                    }
                    last_err = Some(e);
                    break;
                }
            }
        }
        if let Some(e) = last_err {
            return Err(io_err(e));
        }
        #[cfg(unix)]
        if let Err(e) = std::fs::File::open(parent).and_then(|d| d.sync_all()) {
            let ignorable = matches!(
                e.kind(),
                std::io::ErrorKind::Unsupported | std::io::ErrorKind::PermissionDenied
            ) || matches!(e.raw_os_error(), Some(1 | 9 | 22 | 45 | 95 | 102));
            if !ignorable {
                return Err(io_err(e));
            }
        }
        Ok(())
    })();
    if write.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    write
}

const MAX_UPLOAD_DIR_DEPTH: usize = 64;
const CLOUD_DIR_PREP_CONCURRENCY: usize = 6;
const SMALL_UPLOAD_CONCURRENCY_THRESHOLD_BYTES: u64 = 256 * 1024;
pub(crate) const SMALL_DOWNLOAD_CONCURRENCY_THRESHOLD_BYTES: u64 = 2 * 1024 * 1024;

fn small_upload_concurrency_limit(base_limit: usize) -> usize {
    if base_limit >= 2 {
        base_limit.max(base_limit.saturating_mul(3).min(16))
    } else {
        1
    }
}

fn small_download_concurrency_limit(base_limit: usize) -> usize {
    if base_limit >= 2 {
        base_limit.max(base_limit.saturating_mul(3).min(8))
    } else {
        1
    }
}

fn flush_coalesce_delay_ms(task_count: usize) -> u64 {
    if task_count >= 20_000 {
        4_000
    } else if task_count >= 5_000 {
        2_000
    } else if task_count >= 1_000 {
        800
    } else {
        300
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct UploadItem {
    local_path: String,
    rel_dir: Vec<String>,
    size: u64,
}

#[derive(Debug, Default)]
struct ExpandedUploadPlan {
    files: Vec<UploadItem>,
    dirs_to_ensure: Vec<Vec<String>>,
    skipped_count: usize,
    skipped_symlinks: usize,
    skipped_unreadable: usize,
    skipped_special: usize,
    skipped_samples: Vec<Value>,
}

const MAX_SKIPPED_SAMPLES: usize = 20;

fn push_skipped_sample(plan: &mut ExpandedUploadPlan, name: &str, reason: &'static str, detail: Option<&str>) {
    if plan.skipped_samples.len() >= MAX_SKIPPED_SAMPLES {
        return;
    }
    let mut entry = json!({ "name": name, "reason": reason });
    if let Some(d) = detail.filter(|s| !s.is_empty()) {
        entry["detail"] = json!(d);
    }
    plan.skipped_samples.push(entry);
}

#[derive(Debug, Default)]
struct CloudDirResolution {
    resolved: HashMap<Vec<String>, String>,
    created_dirs: usize,
    fresh_dirs: HashSet<String>,
}

fn safe_sidecar_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Strip heavy multipart/baseline state once an upload completes while keeping
/// the stamp fields needed by `attributable_upload()`.
fn compact_completed_checkpoint(kind: &str, checkpoint: &Value) -> Value {
    if kind != "upload" {
        return json!({});
    }
    let Some(obj) = checkpoint.as_object() else {
        return json!({});
    };
    let mut compact = serde_json::Map::new();
    for key in ["size", "modified", "identity"] {
        if let Some(val) = obj.get(key) {
            if !val.is_null() {
                compact.insert(key.to_owned(), val.clone());
            }
        }
    }
    Value::Object(compact)
}

#[cfg(test)]
fn expand_upload_sources(raw_paths: &[String]) -> Result<ExpandedUploadPlan> {
    expand_upload_sources_with_options(raw_paths, false, || Ok(()), |_, _| {})
}

fn expand_upload_sources_with_options<C, F>(
    raw_paths: &[String],
    merge_duplicate_root_dirs: bool,
    mut check_cancel: C,
    mut on_progress: F,
) -> Result<ExpandedUploadPlan>
where
    C: FnMut() -> Result<()>,
    F: FnMut(usize, usize),
{
    let mut plan = ExpandedUploadPlan::default();
    let mut seen_dirs: HashSet<Vec<String>> = HashSet::new();
    let mut seen_raw_sources: HashSet<PathBuf> = HashSet::new();
    let mut used_root_dirs: HashMap<String, PathBuf> = HashMap::new();
    let mut queue: VecDeque<(PathBuf, Vec<String>, usize)> = VecDeque::new();

    for raw in raw_paths {
        check_cancel()?;
        let path = Path::new(raw);
        let Some(os_name) = path.file_name() else {
            return Err(err("UPLOAD_SOURCE_PATH", "请选择需要上传的本地文件或文件夹"));
        };
        if !path.is_absolute() {
            return Err(err("UPLOAD_SOURCE_PATH", "请选择需要上传的本地文件或文件夹"));
        }
        let dedup_key = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if !seen_raw_sources.insert(dedup_key.clone()) {
            continue;
        }
        match std::fs::symlink_metadata(path) {
            Err(_) => {
                plan.files.push(UploadItem {
                    local_path: raw.clone(),
                    rel_dir: Vec::new(),
                    size: 0,
                });
                if plan.files.len() % 256 == 0 {
                    on_progress(plan.dirs_to_ensure.len(), plan.files.len());
                }
            }
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(err(
                        "UPLOAD_SOURCE_TYPE",
                        "暂不支持直接上传符号链接，请选择普通文件或文件夹",
                    ));
                }
                if meta.is_file() {
                    plan.files.push(UploadItem {
                        local_path: raw.clone(),
                        rel_dir: Vec::new(),
                        size: meta.len(),
                    });
                    if plan.files.len() % 256 == 0 {
                        on_progress(plan.dirs_to_ensure.len(), plan.files.len());
                    }
                } else if meta.is_dir() {
                    let dir_name = crate::protocol::safe_name(&os_name.to_string_lossy());
                    if dir_name.is_empty() {
                        return Err(err("UPLOAD_SOURCE_PATH", "文件夹名称无效"));
                    }
                    if let Some(prev) = used_root_dirs.get(&dir_name) {
                        if prev != &dedup_key && !merge_duplicate_root_dirs {
                            return Err(err(
                                "CONFLICT",
                                format!("同时选择了多个同名顶层文件夹「{dir_name}」，请分批上传或重命名后重试"),
                            ));
                        }
                    } else {
                        used_root_dirs.insert(dir_name.clone(), dedup_key);
                    }
                    queue.push_back((path.to_path_buf(), vec![dir_name], 1));
                } else {
                    return Err(err(
                        "UPLOAD_SOURCE_TYPE",
                        "请选择普通文件或文件夹上传，当前路径类型不支持",
                    ));
                }
            }
        }
    }

    while let Some((dir_path, rel_segments, depth)) = queue.pop_front() {
        check_cancel()?;
        if seen_dirs.insert(rel_segments.clone()) {
            plan.dirs_to_ensure.push(rel_segments.clone());
            if plan.dirs_to_ensure.len() % 64 == 0 {
                on_progress(plan.dirs_to_ensure.len(), plan.files.len());
            }
        }

        let entries = std::fs::read_dir(&dir_path)
            .map_err(|e| err("LOCAL_IO", format!("无法读取文件夹 {}: {e}", dir_path.display())))?;
        let mut sorted: Vec<(String, PathBuf)> = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| {
                err("LOCAL_IO", format!("无法遍历文件夹 {}: {e}", dir_path.display()))
            })?;
            let child_name = entry.file_name().to_string_lossy().into_owned();
            sorted.push((child_name, entry.path()));
        }
        sorted.sort_by(|a, b| a.0.cmp(&b.0));

        for (raw_child_name, child_path) in sorted {
            let child_meta = match std::fs::symlink_metadata(&child_path) {
                Ok(meta) => meta,
                Err(e) => {
                    plan.skipped_count += 1;
                    plan.skipped_unreadable += 1;
                    push_skipped_sample(
                        &mut plan,
                        &raw_child_name,
                        "unreadable",
                        Some(io_kind_label(&e)),
                    );
                    continue;
                }
            };
            if child_meta.file_type().is_symlink() {
                plan.skipped_count += 1;
                plan.skipped_symlinks += 1;
                push_skipped_sample(&mut plan, &raw_child_name, "symlink", None);
                continue;
            }
            if child_meta.is_file() {
                plan.files.push(UploadItem {
                    local_path: child_path.to_string_lossy().into_owned(),
                    rel_dir: rel_segments.clone(),
                    size: child_meta.len(),
                });
                if plan.files.len() % 256 == 0 {
                    check_cancel()?;
                    on_progress(plan.dirs_to_ensure.len(), plan.files.len());
                }
            } else if child_meta.is_dir() {
                if depth >= MAX_UPLOAD_DIR_DEPTH {
                    return Err(err(
                        "INVALID_ARG",
                        format!("文件夹层级超过 {MAX_UPLOAD_DIR_DEPTH} 层限制"),
                    ));
                }
                let child_name = crate::protocol::safe_name(&raw_child_name);
                if child_name.is_empty() {
                    plan.skipped_count += 1;
                    plan.skipped_special += 1;
                    push_skipped_sample(&mut plan, &raw_child_name, "invalid_name", None);
                    continue;
                }
                let mut child_segments = rel_segments.clone();
                child_segments.push(child_name);
                queue.push_back((child_path, child_segments, depth + 1));
            } else {
                plan.skipped_count += 1;
                plan.skipped_special += 1;
                push_skipped_sample(&mut plan, &raw_child_name, "unsupported_type", None);
            }
        }
    }

    on_progress(plan.dirs_to_ensure.len(), plan.files.len());
    Ok(plan)
}

async fn list_child_dirs<F, Fut>(parent_fid: &str, core_call: &F) -> Result<HashMap<String, String>>
where
    F: Fn(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    let mut dirs = HashMap::new();
    let mut page = 1_u64;
    loop {
        let res = core_call(
            "fs.list",
            json!({
                "pdirFid": parent_fid,
                "page": page,
                "size": 100,
                "sort": "file_type:asc,file_name:asc"
            }),
        )
        .await?;
        let Some(items) = res["list"].as_array().or_else(|| res["items"].as_array()) else {
            break;
        };
        for item in items {
            if item["dir"].as_bool() == Some(true) {
                let fid = item["fid"].as_str().unwrap_or("");
                let name = item["name"].as_str().unwrap_or("");
                if !fid.is_empty() && !name.is_empty() {
                    dirs.entry(name.to_owned()).or_insert_with(|| fid.to_owned());
                }
            }
        }
        let has_more = res["hasMore"].as_bool();
        let known_total = res["total"].as_i64().unwrap_or(-1);
        let exhausted = items.is_empty()
            || match has_more {
                Some(false) => true,
                Some(true) => false,
                None => {
                    (known_total >= 0 && (page * 100) >= known_total as u64) || items.len() < 100
                }
            };
        if exhausted || page >= 500 {
            break;
        }
        page += 1;
    }
    Ok(dirs)
}

async fn find_child_dir_fid<F, Fut>(
    parent_fid: &str,
    dir_name: &str,
    attempts: usize,
    core_call: &F,
) -> Result<(Option<String>, HashMap<String, String>)>
where
    F: Fn(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    let mut last_map = HashMap::new();
    let mut delay_ms = 150_u64;
    for attempt in 0..attempts.max(1) {
        if attempt > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            delay_ms = (delay_ms * 2).min(600);
        }
        let map = list_child_dirs(parent_fid, core_call).await?;
        if let Some(fid) = map.get(dir_name) {
            return Ok((Some(fid.clone()), map));
        }
        last_map = map;
    }
    Ok((None, last_map))
}

async fn create_cloud_dir<F, Fut>(
    parent_fid: &str,
    dir_name: &str,
    core_call: &F,
) -> Result<(String, bool, Option<HashMap<String, String>>)>
where
    F: Fn(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    let mkdir_res = core_call(
        "fs.mkdir",
        json!({ "pdirFid": parent_fid, "name": dir_name }),
    )
    .await;

    match mkdir_res {
        Ok(res) => {
            if let Some(fid) = res["fid"].as_str().filter(|s| !s.is_empty()) {
                return Ok((fid.to_owned(), true, None));
            }
            if res["done"].as_bool() != Some(true) {
                if let Some(task_id) = res["taskId"].as_str().filter(|s| !s.is_empty()) {
                    let _ = core_call(
                        "fs.waitTask",
                        json!({ "taskIds": [task_id], "timeout": 30000, "interval": 400 }),
                    )
                    .await;
                }
            }
            let (found, refreshed) =
                find_child_dir_fid(parent_fid, dir_name, 4, core_call).await?;
            let fid = found.ok_or_else(|| {
                err("STORAGE", format!("已在云端提交创建「{dir_name}」，但暂未获取到目录标识，请稍后重试"))
            })?;
            Ok((fid, true, Some(refreshed)))
        }
        Err(e) => {
            if matches!(e.code.as_str(), "NEED_LOGIN" | "ABORTED") {
                return Err(e);
            }
            let (found, refreshed) =
                find_child_dir_fid(parent_fid, dir_name, 2, core_call).await?;
            match found {
                Some(fid) => Ok((fid, false, Some(refreshed))),
                None => Err(e),
            }
        }
    }
}

async fn ensure_cloud_upload_dirs<F, Fut, C, P, L, FutL>(
    base_pdir_fid: &str,
    dirs_to_ensure: &[Vec<String>],
    mut check_session: C,
    core_call: F,
    mut on_progress: P,
    mut on_level_resolved: L,
) -> Result<CloudDirResolution>
where
    F: Fn(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<Value>>,
    C: FnMut() -> Result<()>,
    P: FnMut(usize, usize),
    L: FnMut(Vec<(Vec<String>, String, bool)>) -> FutL,
    FutL: Future<Output = Result<()>>,
{
    let mut out = CloudDirResolution::default();
    out.resolved.insert(Vec::new(), base_pdir_fid.to_owned());
    let total_dirs = dirs_to_ensure.len();
    on_progress(0, total_dirs);
    if dirs_to_ensure.is_empty() {
        return Ok(out);
    }

    let mut by_depth: std::collections::BTreeMap<usize, Vec<Vec<String>>> =
        std::collections::BTreeMap::new();
    for rel_segments in dirs_to_ensure {
        by_depth
            .entry(rel_segments.len())
            .or_default()
            .push(rel_segments.clone());
    }

    let mut existing_children: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut done_dirs = 0_usize;

    for (_depth, level_dirs) in by_depth {
        check_session()?;
        let mut needed_parents: Vec<String> = Vec::new();
        let mut seen_parents: HashSet<String> = HashSet::new();
        let mut level_entries: Vec<(Vec<String>, String, String)> = Vec::with_capacity(level_dirs.len());
        for rel_segments in level_dirs {
            let parent_segments = &rel_segments[..rel_segments.len() - 1];
            let dir_name = rel_segments.last().expect("non-empty dir segments").clone();
            let parent_fid = out
                .resolved
                .get(parent_segments)
                .cloned()
                .ok_or_else(|| err("STORAGE", "云端父目录解析失败"))?;
            if !existing_children.contains_key(&parent_fid) && seen_parents.insert(parent_fid.clone()) {
                needed_parents.push(parent_fid.clone());
            }
            level_entries.push((rel_segments, parent_fid, dir_name));
        }

        if !needed_parents.is_empty() {
            let core_ref = &core_call;
            let fetched: Vec<(String, Result<HashMap<String, String>>)> =
                stream::iter(needed_parents.into_iter().map(|pfid| async move {
                    let res = list_child_dirs(&pfid, core_ref).await;
                    (pfid, res)
                }))
                .buffer_unordered(CLOUD_DIR_PREP_CONCURRENCY)
                .collect()
                .await;
            for (pfid, res) in fetched {
                existing_children.insert(pfid, res?);
            }
        }

        let mut to_create: Vec<(Vec<String>, String, String)> = Vec::new();
        let mut level_resolved: Vec<(Vec<String>, String, bool)> =
            Vec::with_capacity(level_entries.len());
        for (rel_segments, parent_fid, dir_name) in level_entries {
            if let Some(existing_fid) = existing_children
                .get(&parent_fid)
                .and_then(|children| children.get(&dir_name))
                .cloned()
            {
                out.resolved.insert(rel_segments.clone(), existing_fid.clone());
                level_resolved.push((rel_segments, existing_fid, false));
                done_dirs += 1;
            } else {
                to_create.push((rel_segments, parent_fid, dir_name));
            }
        }
        on_progress(done_dirs, total_dirs);

        if !to_create.is_empty() {
            check_session()?;
            let core_ref = &core_call;
            let mut stream = stream::iter(to_create.into_iter().map(
                |(rel_segments, parent_fid, dir_name)| async move {
                    let res = create_cloud_dir(&parent_fid, &dir_name, core_ref).await;
                    (rel_segments, parent_fid, dir_name, res)
                },
            ))
            .buffer_unordered(CLOUD_DIR_PREP_CONCURRENCY);

            let mut first_err: Option<Error> = None;
            while let Some((rel_segments, parent_fid, dir_name, res)) = stream.next().await {
                match res {
                    Ok((child_fid, created, refreshed)) => {
                        if let Some(map) = refreshed {
                            existing_children
                                .entry(parent_fid.clone())
                                .or_default()
                                .extend(map);
                        }
                        if created {
                            out.created_dirs += 1;
                            out.fresh_dirs.insert(child_fid.clone());
                        }
                        existing_children
                            .entry(parent_fid)
                            .or_default()
                            .insert(dir_name, child_fid.clone());
                        existing_children.entry(child_fid.clone()).or_default();
                        out.resolved.insert(rel_segments.clone(), child_fid.clone());
                        level_resolved.push((rel_segments, child_fid, created));
                        done_dirs += 1;
                        on_progress(done_dirs, total_dirs);
                    }
                    Err(e) => {
                        if first_err.is_none() {
                            first_err = Some(e);
                        }
                    }
                }
            }
            if let Some(err) = first_err {
                if !level_resolved.is_empty() {
                    let _ = on_level_resolved(level_resolved).await;
                }
                return Err(err);
            }
        }
        if !level_resolved.is_empty() {
            on_level_resolved(level_resolved).await?;
        }
    }

    Ok(out)
}

fn compute_transfer_summary(tasks: &[Task]) -> Value {
    let (mut running, mut pending, mut paused, mut failed, mut finished) =
        (0_u64, 0_u64, 0_u64, 0_u64, 0_u64);
    let (mut down_speed, mut up_speed) = (0_u64, 0_u64);
    for t in tasks {
        match t.status.as_str() {
            "running" => {
                running += 1;
                if t.speed > 0 {
                    if t.kind == "upload" {
                        up_speed = up_speed.saturating_add(t.speed);
                    } else {
                        down_speed = down_speed.saturating_add(t.speed);
                    }
                }
            }
            "pending" => pending += 1,
            "paused" => paused += 1,
            "error" => failed += 1,
            "done" | "canceled" => finished += 1,
            _ => {}
        }
    }
    json!({
        "total": tasks.len(),
        "active": running + pending,
        "running": running,
        "pending": pending,
        "paused": paused,
        "failed": failed,
        "finished": finished,
        "downSpeed": down_speed,
        "upSpeed": up_speed,
    })
}

impl TransferManager {
    pub fn open(core: Core) -> Result<Self> {
        let path = core.profile_dir().join("transfer-tasks.json");
        let checkpoint_dir = core.profile_dir().join("transfer-checkpoints");
        let (mut tasks, mut changed): (Vec<Task>, bool) = match std::fs::read(&path) {
            Ok(bytes) => (serde_json::from_slice(&bytes)
                .map_err(|_| err("LOCAL_IO", "任务记录损坏，原文件已保留"))?, false),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Vec::new(), true),
            Err(e) => return Err(io_err(e)),
        };
        let current_key = core.account_key();
        let current_uid = core.account_user_id();
        let open_ts = now();
        let mut resumable_ids = HashSet::new();
        for t in &mut tasks {
            if t.share_context.is_some() && !t.was_share {
                t.was_share = true;
                changed = true;
            }
            if t.share_pwd_id.is_none() {
                if let Some(sc) = t.share_context.as_ref() {
                    t.share_pwd_id = Some(sc.pwd_id.clone());
                    changed = true;
                }
            }
            if t.kind == "download" && t.status != "done" && t.size == 0 && t.size_known {
                t.size_known = false;
                changed = true;
            }
            if t.share_context.is_some() {
                let expired_err = t.status == "error"
                    && (open_ts.saturating_sub(t.updated_at) > 86_400_000
                        || !task_matches_account(t, current_key.as_deref(), current_uid.as_deref()));
                if matches!(t.status.as_str(), "done" | "canceled") || expired_err {
                    t.share_context = None;
                    changed = true;
                }
            }
            if !matches!(t.status.as_str(), "done" | "canceled") && safe_sidecar_id(&t.id) {
                let sidecar = checkpoint_dir.join(format!("{}.json", t.id));
                if let Ok(bytes) = std::fs::read(&sidecar) {
                    if let Ok(cp) = serde_json::from_slice::<Value>(&bytes) {
                        if !cp.is_null() {
                            t.checkpoint = cp;
                        }
                    }
                }
                resumable_ids.insert(t.id.clone());
            }
            if t.status == "running" || t.status == "pending" {
                t.status = "paused".into();
                t.error = Some("应用曾中断，可继续任务".into());
                changed = true;
            }
            // Sent rates are ephemeral. Keep a valid saved queue on disk as-is
            // when only the in-memory display needs clearing.
            t.speed = 0;
            t.eta = -1;
        }
        if let Ok(entries) = std::fs::read_dir(&checkpoint_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().and_then(|s| s.to_str()) == Some("json") {
                    let keep = p
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .is_some_and(|stem| resumable_ids.contains(stem));
                    if !keep {
                        let _ = std::fs::remove_file(p);
                    }
                }
            }
        }
        let engine = crate::engine::EngineState::new(&core)?;
        let initial_seq = u64::from(changed);
        let result = Self {
            expected_generation: None,
            inner: Arc::new(Inner {
                core,
                tasks: Mutex::new(tasks),
                active: Mutex::new(HashMap::new()),
                controls: AsyncMutex::new(()),
                disk: Mutex::new(()),
                path,
                checkpoint_dir,
                persist_seq: AtomicU64::new(initial_seq),
                persisted_seq: AtomicU64::new(0),
                pending_sidecar_cleanups: Mutex::new(Vec::new()),
                fresh_upload_dirs: Mutex::new(HashMap::new()),
                next_prep_id: AtomicU64::new(0),
                upload_prep: Mutex::new(UploadPrepState::default()),
                started: AtomicBool::new(false),
                flusher_started: AtomicBool::new(false),
                wake: Arc::new(Notify::new()),
                flush_notify: Arc::new(Notify::new()),
                changed: Arc::new(Notify::new()),
                revision: AtomicU64::new(1),
                reset_revision: AtomicU64::new(1),
                last_progress_notify: AtomicU64::new(0),
                observer: Mutex::new(None),
                engine,
            }),
        };
        if changed {
            result.persist()?;
        }
        Ok(result)
    }
    fn mark_dirty(&self) -> u64 {
        self.inner.persist_seq.fetch_add(1, Ordering::AcqRel) + 1
    }
    fn mark_persisted(&self, seq: u64) {
        self.inner.persisted_seq.fetch_max(seq, Ordering::Release);
    }
    fn checkpoint_sidecar_path(&self, id: &str) -> Option<PathBuf> {
        safe_sidecar_id(id).then(|| self.inner.checkpoint_dir.join(format!("{id}.json")))
    }
    fn write_checkpoint_sidecar(&self, id: &str, checkpoint: &Value) -> Result<()> {
        if checkpoint.is_null()
            || checkpoint
                .as_object()
                .is_some_and(serde_json::Map::is_empty)
        {
            self.remove_checkpoint_sidecar(id);
            return Ok(());
        }
        let Some(path) = self.checkpoint_sidecar_path(id) else {
            return Ok(());
        };
        atomic_json(&path, checkpoint)
    }
    pub(crate) fn remove_checkpoint_sidecar(&self, id: &str) {
        if let Some(path) = self.checkpoint_sidecar_path(id) {
            let _ = std::fs::remove_file(path);
        }
    }
    pub(crate) fn register_fresh_upload_dirs(&self, generation: u64, dirs: &HashSet<String>) {
        if dirs.is_empty() {
            return;
        }
        if let Ok(mut map) = self.inner.fresh_upload_dirs.lock() {
            map.retain(|(gen, _), _| *gen == generation);
            for fid in dirs {
                map.entry((generation, fid.clone())).or_default();
            }
        }
    }
    #[allow(dead_code)]
    pub(crate) fn claim_fresh_upload_baseline(
        &self,
        generation: u64,
        parent: &str,
        normalized_name: &str,
    ) -> bool {
        let Ok(mut map) = self.inner.fresh_upload_dirs.lock() else {
            return false;
        };
        let Some(claimed) = map.get_mut(&(generation, parent.to_owned())) else {
            return false;
        };
        claimed.insert(normalized_name.to_owned())
    }
    fn begin_upload_prep(&self) -> UploadPrepGuard {
        let prep_id = self.inner.next_prep_id.fetch_add(1, Ordering::AcqRel) + 1;
        UploadPrepGuard {
            inner: self.inner.clone(),
            prep_id,
        }
    }
    fn set_upload_prep(
        &self,
        prep_id: u64,
        active: bool,
        phase: &'static str,
        done_dirs: usize,
        total_dirs: usize,
        total_files: usize,
    ) {
        if let Ok(mut prep) = self.inner.upload_prep.lock() {
            if prep.prep_id <= prep_id {
                *prep = UploadPrepState {
                    prep_id,
                    active,
                    phase,
                    done_dirs,
                    total_dirs,
                    total_files,
                };
            }
        }
    }
    pub fn mark_active_downloads_coupon(&self, task_id: Option<&str>, ratio: f64) {
        if !ratio.is_finite() || ratio <= 0.0 {
            return;
        }
        let active = self.inner.active.lock().unwrap();
        for (id, worker) in active.iter() {
            if worker.kind == "download" && task_id.is_none_or(|tid| tid == id) {
                worker.tel.set_coupon_used(true, Some(ratio));
            }
        }
    }
    pub(crate) fn task_belongs_to_current_account(&self, task: &Task) -> bool {
        let key = self.inner.core.account_key();
        let uid = self.inner.core.account_user_id();
        task_matches_account(task, key.as_deref(), uid.as_deref())
    }
    pub fn engine_kind(&self) -> &'static str {
        crate::engine::ENGINE_KIND
    }
    pub fn set_observer(&self, observer: Arc<dyn Fn(Value) + Send + Sync>) {
        if let Ok(mut guard) = self.inner.observer.lock() {
            *guard = Some(observer);
        }
    }
    #[allow(dead_code)]
    pub(crate) fn active_large_download_count(&self) -> usize {
        self.inner
            .active
            .lock()
            .unwrap()
            .values()
            .filter(|a| a.kind == "download" && a.is_large_download)
            .count()
            .max(1)
    }
    #[allow(dead_code)]
    pub(crate) fn small_regular_download_fids(&self, exclude_fid: &str, limit: usize) -> Vec<String> {
        if limit == 0 {
            return Vec::new();
        }
        let account = self.inner.core.account_key();
        let account_uid = self.inner.core.account_user_id();
        let tasks = self.inner.tasks.lock().unwrap();
        let mut seen = HashSet::with_capacity(limit + 1);
        seen.insert(exclude_fid.to_owned());
        let mut out = Vec::with_capacity(limit);
        let is_eligible = |t: &Task| {
            t.kind == "download"
                && t.share_context.is_none()
                && task_matches_account(t, account.as_deref(), account_uid.as_deref())
                && t.size_known
                && t.size > 0
                && t.size <= SMALL_DOWNLOAD_CONCURRENCY_THRESHOLD_BYTES
                && t.checkpoint.as_object().is_none_or(|m| m.is_empty())
        };
        // Prioritize already-dispatched peers waiting on the batch lock, then pending head items.
        for status_target in ["running", "pending"] {
            for t in tasks.iter().filter(|t| t.status == status_target && is_eligible(t)) {
                if let Some(fid) = t.fid.as_deref().filter(|s| !s.is_empty()) {
                    if seen.insert(fid.to_owned()) {
                        out.push(fid.to_owned());
                        if out.len() >= limit {
                            return out;
                        }
                    }
                }
            }
        }
        out
    }
    pub(crate) fn emit_telemetry(&self, sample: Value) {
        let cb = self.inner.observer.lock().ok().and_then(|g| g.clone());
        if let Some(cb) = cb {
            cb(sample);
        }
    }
    pub(crate) fn is_local_path_reserved(
        &self,
        exclude_id: &str,
        normalized_key: &str,
        key_fn: impl Fn(&str) -> String,
    ) -> bool {
        self.inner
            .tasks
            .lock()
            .unwrap()
            .iter()
            .any(|t| {
                t.id != exclude_id
                    && t.local_path
                        .as_deref()
                        .is_some_and(|p| key_fn(p) == normalized_key)
            })
    }
    fn has_pending_or_active_work(&self) -> bool {
        let active_any = !self.inner.active.lock().unwrap().is_empty();
        if active_any {
            return true;
        }
        self.inner
            .tasks
            .lock()
            .unwrap()
            .iter()
            .any(|t| t.status == "pending")
    }
    fn drain_flushed_sidecars(&self) {
        let flushed_seq = self.inner.persisted_seq.load(Ordering::Acquire);
        let to_clean = {
            let mut pending = self.inner.pending_sidecar_cleanups.lock().unwrap();
            if pending.is_empty() {
                return;
            }
            let mut ready = Vec::new();
            let mut keep = Vec::new();
            for (seq, id) in pending.drain(..) {
                if seq <= flushed_seq {
                    ready.push(id);
                } else {
                    keep.push((seq, id));
                }
            }
            *pending = keep;
            ready
        };
        for id in to_clean {
            self.remove_checkpoint_sidecar(&id);
        }
    }
    fn flush_dirty_sync(&self) -> Result<()> {
        self.persist_group(false)?;
        self.drain_flushed_sidecars();
        Ok(())
    }
    pub async fn flush_pending(&self) -> Result<()> {
        let mgr = self.clone();
        tokio::task::spawn_blocking(move || mgr.flush_dirty_sync())
            .await
            .map_err(|_| err("LOCAL_IO", "无法刷盘任务队列"))?
    }
    fn start_flusher(&self) {
        if self.inner.flusher_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            loop {
                let Some(inner) = weak.upgrade() else {
                    break;
                };
                let notify = inner.flush_notify.clone();
                let notified = notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if inner.persist_seq.load(Ordering::Acquire)
                    <= inner.persisted_seq.load(Ordering::Acquire)
                {
                    drop(inner);
                    notified.await;
                    continue;
                }
                let manager = Self {
                    inner,
                    expected_generation: None,
                };
                if manager.has_pending_or_active_work() {
                    let task_count = manager.inner.tasks.lock().unwrap().len();
                    tokio::time::sleep(std::time::Duration::from_millis(flush_coalesce_delay_ms(
                        task_count,
                    )))
                    .await;
                }
                let flush_mgr = manager.clone();
                if !matches!(
                    tokio::task::spawn_blocking(move || flush_mgr.flush_dirty_sync()).await,
                    Ok(Ok(()))
                ) {
                    // A full or read-only disk leaves the queue dirty. Retry without
                    // spinning on an atomic rename that cannot yet succeed.
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
            }
        });
    }
    fn start_scheduler(&self) {
        self.start_flusher();
        if self.inner.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let mut wait_first = true;
            loop {
                let Some(inner) = weak.upgrade() else {
                    break;
                };
                let wake = inner.wake.clone();
                let notified = wake.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if wait_first {
                    wait_first = false;
                    drop(inner);
                    notified.await;
                    continue;
                }
                let manager = Self {
                    inner,
                    expected_generation: None,
                };
                manager.pump();
                drop(manager);
                notified.await;
            }
        });
    }
    pub fn notify_scheduler(&self) {
        self.inner.wake.notify_one();
    }
    pub fn notify_change(&self) {
        {
            let _tasks = self.inner.tasks.lock().unwrap();
            self.reset_view();
        }
        self.inner.changed.notify_waiters();
    }
    // Called with the tasks mutex held, so a revision and its contents are read together.
    fn next_revision(&self) -> u64 {
        self.inner.revision.fetch_add(1, Ordering::AcqRel) + 1
    }
    fn reset_view(&self) {
        self.inner.reset_revision.store(self.next_revision(), Ordering::Release);
    }
    pub fn revision(&self) -> u64 {
        self.inner.revision.load(Ordering::Acquire)
    }
    pub async fn wait_change(&self, seen: u64) -> u64 {
        loop {
            let notified = self.inner.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let current = self.revision();
            if current != seen {
                return current;
            }
            notified.await;
        }
    }
    pub(crate) fn bound_generation(&self) -> Result<u64> {
        let generation = self
            .expected_generation
            .unwrap_or_else(|| self.inner.core.session_generation());
        self.inner.core.ensure_session(generation)?;
        Ok(generation)
    }
    pub(crate) fn check_session(&self) -> Result<()> {
        self.bound_generation().map(|_| ())
    }
    pub fn snapshot(&self) -> Value {
        let key = self.inner.core.account_key();
        let uid = self.inner.core.account_user_id();
        let tasks = self.inner.tasks.lock().unwrap();
        Value::Array(
            tasks
                .iter()
                .map(|t| public_task(t, task_matches_account(t, key.as_deref(), uid.as_deref())))
                .collect(),
        )
    }

    pub fn snapshot_since(&self, after: Option<u64>) -> Value {
        let key = self.inner.core.account_key();
        let uid = self.inner.core.account_user_id();
        let tasks = self.inner.tasks.lock().unwrap();
        let revision = self.revision();
        if after == Some(revision) {
            return json!({ "revision": revision });
        }
        let summary = compute_transfer_summary(&tasks);
        let reset = self.inner.reset_revision.load(Ordering::Acquire);
        let full = after.is_none_or(|after| after < reset || after > revision);
        let tasks: Vec<_> = tasks
            .iter()
            .filter(|task| full || task.view_revision > after.unwrap_or_default())
            .map(|t| public_task(t, task_matches_account(t, key.as_deref(), uid.as_deref())))
            .collect();
        json!({ "revision": revision, "full": full, "summary": summary, "tasks": tasks })
    }

    pub fn activity(&self) -> Value {
        let tasks = self.inner.tasks.lock().unwrap();
        let (mut running, mut pending, mut done) = (0_u64, 0_u64, 0_u64);
        let (mut total, mut transferred, mut down, mut up) = (0_u64, 0_u64, 0_u64, 0_u64);
        for task in tasks.iter() {
            match task.status.as_str() {
                "running" => {
                    running += 1;
                    if task.kind == "upload" {
                        up = up.saturating_add(task.speed);
                    } else {
                        down = down.saturating_add(task.speed);
                    }
                }
                "pending" => pending += 1,
                "done" => {
                    done += 1;
                    continue;
                }
                _ => continue,
            }
            total = total.saturating_add(task.size);
            transferred = transferred.saturating_add(task.transferred);
        }
        drop(tasks);
        let prep = self
            .inner
            .upload_prep
            .lock()
            .map(|p| p.clone())
            .unwrap_or_default();
        json!({
            "running": running,
            "pending": pending,
            "done": done,
            "total": total,
            "transferred": transferred,
            "downloadSpeed": down,
            "uploadSpeed": up,
            "uploadPrep": {
                "active": prep.active,
                "phase": prep.phase,
                "doneDirs": prep.done_dirs,
                "totalDirs": prep.total_dirs,
                "totalFiles": prep.total_files,
            }
        })
    }

    /// Single-task snapshots avoid serializing the entire GUI queue for every backup poll.
    pub fn task_status(&self, id: &str) -> Result<Value> {
        let t = self.task(id)?;
        let account_match = self.task_belongs_to_current_account(&t);
        Ok(public_task(&t, account_match))
    }
    pub fn completed_download_path(&self, id: &str) -> Result<PathBuf> {
        let task = self.task(id)?;
        if !self.task_belongs_to_current_account(&task)
            || task.kind != "download"
            || task.status != "done"
        {
            return Err(err("NOT_FOUND", "下载文件不可用"));
        }
        task.local_path.map(PathBuf::from).ok_or_else(|| err("NOT_FOUND", "下载文件不可用"))
    }
    /// All local upload source paths still referenced by tasks in the queue (W02 GC guard).
    pub fn referenced_upload_paths(&self) -> HashSet<PathBuf> {
        let tasks = self.inner.tasks.lock().unwrap();
        tasks
            .iter()
            // Completed Web uploads no longer need the staged source. Retain
            // paused, failed and canceled tasks because they support retry.
            .filter(|t| t.kind == "upload" && t.status != "done")
            .filter_map(|t| t.local_path.as_deref())
            .map(PathBuf::from)
            .collect()
    }
    pub fn resumable_upload(&self, path: &str, parent: &str) -> Option<String> {
        let account = self.inner.core.account_key();
        let account_uid = self.inner.core.account_user_id();
        let current = current_file_stamp(path);
        let (found, stale_ids) = {
            let _disk = self.inner.disk.lock().unwrap();
            let active = self.inner.active.lock().unwrap();
            let mut tasks = self.inner.tasks.lock().unwrap();
            let mut found = None;
            let mut stale_ids = Vec::new();
            for t in tasks.iter() {
                if !(t.kind == "upload"
                    && t.local_path.as_deref() == Some(path)
                    && t.pdir_fid.as_deref() == Some(parent)
                    && task_matches_account(t, account.as_deref(), account_uid.as_deref())
                    && matches!(t.status.as_str(), "paused" | "error"))
                {
                    continue;
                }
                if is_upload_checkpoint_fresh(t, current.as_ref()) {
                    if found.is_none() {
                        found = Some(t.id.clone());
                    }
                } else if !active.contains_key(&t.id) {
                    stale_ids.push(t.id.clone());
                }
            }
            if !stale_ids.is_empty() {
                let candidate: Vec<Task> = tasks
                    .iter()
                    .filter(|t| !stale_ids.contains(&t.id))
                    .cloned()
                    .collect();
                let seq = self.mark_dirty();
                if atomic_json(&self.inner.path, &candidate).is_ok() {
                    *tasks = candidate;
                    self.mark_persisted(seq);
                    self.reset_view();
                } else {
                    stale_ids.clear();
                }
            }
            (found, stale_ids)
        };
        if !stale_ids.is_empty() {
            for id in &stale_ids {
                self.remove_checkpoint_sidecar(id);
            }
            self.inner.changed.notify_waiters();
        }
        found
    }
    pub fn attributable_upload(&self, path: &str, parent: &str, fid: &str) -> Option<String> {
        let (size, modified, identity) = current_file_stamp(path)?;
        let account = self.inner.core.account_key();
        let account_uid = self.inner.core.account_user_id();
        self.inner
            .tasks
            .lock()
            .unwrap()
            .iter()
            .find(|t| {
                t.kind == "upload"
                    && t.local_path.as_deref() == Some(path)
                    && t.pdir_fid.as_deref() == Some(parent)
                    && t.fid.as_deref() == Some(fid)
                    && task_matches_account(t, account.as_deref(), account_uid.as_deref())
                    && t.checkpoint["size"].as_u64() == Some(size)
                    && checkpoint_u128(&t.checkpoint["modified"]) == Some(modified)
                    && t.checkpoint
                        .get("identity")
                        .and_then(Value::as_str)
                        .is_none_or(|saved| identity.as_deref() == Some(saved))
                    && matches!(t.status.as_str(), "done" | "paused" | "error")
            })
            .map(|t| t.id.clone())
    }
    pub fn active_uploads(&self, paths: &[String]) -> Vec<Value> {
        self.inner.tasks.lock().unwrap().iter().filter(|t|t.kind=="upload" && matches!(t.status.as_str(),"pending"|"running") && t.local_path.as_ref().is_some_and(|p|paths.contains(p))).map(|t|serde_json::json!({"name":t.name,"size":t.size,"transferred":t.transferred,"speed":t.speed})).collect()
    }
    pub(crate) fn task(&self, id: &str) -> Result<Task> {
        self.inner
            .tasks
            .lock()
            .unwrap()
            .iter()
            .find(|t| t.id == id)
            .cloned()
            .ok_or_else(|| err("NOT_FOUND", "任务不存在"))
    }
    fn update_returning_seq(&self, id: &str, f: impl FnOnce(&mut Task)) -> Result<u64> {
        {
            let mut tasks = self.inner.tasks.lock().unwrap();
            let t = tasks
                .iter_mut()
                .find(|t| t.id == id)
                .ok_or_else(|| err("NOT_FOUND", "任务不存在"))?;
            f(t);
            t.updated_at = now();
            t.view_revision = self.next_revision();
        }
        let seq = self.mark_dirty();
        self.inner.changed.notify_waiters();
        Ok(seq)
    }
    pub(crate) fn update(&self, id: &str, f: impl FnOnce(&mut Task), persist: bool) -> Result<()> {
        let seq = self.update_returning_seq(id, f)?;
        if persist {
            self.persist_group_at(seq)
        } else {
            Ok(())
        }
    }
    fn append_and_persist_tasks_inner(&self, additions: &mut Vec<Task>, notify: bool) -> Result<()> {
        if additions.is_empty() {
            return Ok(());
        }
        let _disk = self.inner.disk.lock().unwrap();
        let mut tasks = self.inner.tasks.lock().unwrap();
        let previous_len = tasks.len();
        tasks.append(additions);
        let seq = self.mark_dirty();
        if let Err(error) = atomic_json(&self.inner.path, &*tasks) {
            tasks.truncate(previous_len);
            return Err(error);
        }
        self.mark_persisted(seq);
        let revision = self.next_revision();
        for task in &mut tasks[previous_len..] {
            task.view_revision = revision;
        }
        self.inner.changed.notify_waiters();
        if notify {
            self.notify_scheduler();
        }
        Ok(())
    }
    /// Publish a new ownership checkpoint only after it is durable.
    pub(crate) fn update_durable(&self, id: &str, update: impl FnOnce(&mut Task)) -> Result<()> {
        let _disk = self.inner.disk.lock().unwrap();
        let mut tasks = self.inner.tasks.lock().unwrap();
        let index = tasks.iter().position(|task| task.id == id)
            .ok_or_else(|| err("NOT_FOUND", "任务不存在"))?;
        let mut changed = tasks[index].clone();
        update(&mut changed);
        changed.updated_at = now();
        let original = std::mem::replace(&mut tasks[index], changed);
        let seq = self.mark_dirty();
        if let Err(error) = atomic_json(&self.inner.path, &*tasks) {
            tasks[index] = original;
            return Err(error);
        }
        self.mark_persisted(seq);
        tasks[index].view_revision = self.next_revision();
        self.inner.changed.notify_waiters();
        Ok(())
    }

    pub(crate) fn set_task_channel(
        &self,
        id: &str,
        channel: Option<&str>,
        fallback_reason: Option<&str>,
    ) {
        let _ = self.update(
            id,
            |t| {
                t.channel = channel.map(str::to_owned);
                t.fallback_reason = fallback_reason.map(str::to_owned);
            },
            false,
        );
    }

    // A cloud quota failure must not burn through a whole queue of uploads.
    // Keep other accounts, the opposite direction and running tasks untouched.
    fn pause_pending_for_capacity(&self, kind: &str, account: Option<&str>) -> usize {
        let mut paused = 0usize;
        {
            let mut tasks = self
                .inner
                .tasks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let ts = now();
            let rev = self.next_revision();
            for t in tasks.iter_mut() {
                if t.kind == kind && t.status == "pending" && t.account_key.as_deref() == account {
                    t.status = "paused".into();
                    t.error = Some(if kind == "upload" { "网盘空间不足，已暂停等待上传的任务" } else { "本地磁盘空间不足，已暂停等待下载的任务" }.into());
                    t.updated_at = ts;
                    t.view_revision = rev;
                    paused += 1;
                }
            }
        }
        if paused > 0 {
            let seq = self.mark_dirty();
            self.inner.changed.notify_waiters();
            let _ = self.persist_group_at(seq);
        }
        paused
    }

    pub(crate) fn reset_sample(&self, id: &str) {
        if let Ok(mut tasks) = self.inner.tasks.lock() {
            if let Some(t) = tasks.iter_mut().find(|t| t.id == id) {
                t.sample = None;
            }
        }
    }
    pub(crate) fn progress(&self, id: &str, bytes: u64, total: u64) -> Result<()> {
        self.progress_with_telemetry(id, bytes, total, None)
    }
    pub(crate) fn progress_with_telemetry(
        &self,
        id: &str,
        bytes: u64,
        total: u64,
        tel: Option<&RunTelemetry>,
    ) -> Result<()> {
        let mut computed_bps = 0u64;
        {
            let mut tasks = self.inner.tasks.lock().unwrap();
            let t = tasks
                .iter_mut()
                .find(|t| t.id == id)
                .ok_or_else(|| err("NOT_FOUND", "任务不存在"))?;
            let inst = std::time::Instant::now();
            if let Some((at, old)) = t.sample {
                let elapsed_ms = inst.duration_since(at).as_millis() as u64;
                if elapsed_ms >= 250 {
                    if bytes >= old {
                        let bps = bytes.saturating_sub(old).saturating_mul(1000) / elapsed_ms.max(1);
                        t.speed = bps;
                        computed_bps = bps;
                    }
                    t.sample = Some((inst, bytes));
                }
            } else {
                t.sample = Some((inst, bytes));
            }
            t.size = total;
            t.transferred = bytes;
            t.eta = if t.speed > 0 {
                // `checked_div` keeps the guard and the division in one expression, which
                // is also what makes the intent obvious to a reader.
                total
                    .saturating_sub(bytes)
                    .checked_div(t.speed)
                    .unwrap_or(0) as i64
            } else {
                -1
            };
            t.updated_at = now();
            t.view_revision = self.next_revision();
        }
        if let Some(tel) = tel {
            if computed_bps > 0 {
                tel.update_peak_bps(computed_bps);
            }
        }
        let now_ms = now();
        let prev = self.inner.last_progress_notify.load(Ordering::Relaxed);
        if bytes == 0 || bytes >= total || now_ms.saturating_sub(prev) >= 80 {
            self.inner.last_progress_notify.store(now_ms, Ordering::Relaxed);
            self.inner.changed.notify_waiters();
        }
        Ok(())
    }
    /// Persist per-task crash-recovery checkpoint to its own sidecar file so ongoing
    /// transfers avoid O(N^2) rewrites of the full queue file while staying crash-safe.
    pub(crate) fn checkpoint(&self, id: &str, checkpoint: Value) -> Result<()> {
        self.write_checkpoint_sidecar(id, &checkpoint)?;
        self.checkpoint_in_memory(id, checkpoint)
    }
    /// Update in-memory task checkpoint without writing a disk sidecar file.
    /// Used for small single-part uploads (<4 MiB) to eliminate per-stage atomic FS writes
    /// while keeping `t.checkpoint` (including `attributable_upload` file stamps) intact.
    pub(crate) fn checkpoint_in_memory(&self, id: &str, checkpoint: Value) -> Result<()> {
        {
            let mut tasks = self.inner.tasks.lock().unwrap();
            let t = tasks
                .iter_mut()
                .find(|t| t.id == id)
                .ok_or_else(|| err("NOT_FOUND", "任务不存在"))?;
            t.checkpoint = checkpoint;
            t.updated_at = now();
            t.view_revision = self.next_revision();
        }
        self.inner.changed.notify_waiters();
        Ok(())
    }
    fn persist(&self) -> Result<()> {
        self.persist_group(true)
    }
    fn persist_group(&self, force: bool) -> Result<()> {
        let target = if force {
            self.mark_dirty()
        } else {
            self.inner.persist_seq.load(Ordering::Acquire)
        };
        self.persist_group_at(target)
    }
    fn persist_group_at(&self, target: u64) -> Result<()> {
        let _disk = self.inner.disk.lock().unwrap();
        if target > 0 && self.inner.persisted_seq.load(Ordering::Acquire) >= target {
            return Ok(());
        }
        let (captured, snapshot) = {
            let tasks = self.inner.tasks.lock().unwrap();
            (self.inner.persist_seq.load(Ordering::Acquire), tasks.clone())
        };
        atomic_json(&self.inner.path, &snapshot)?;
        self.mark_persisted(captured);
        Ok(())
    }
    fn pump(&self) {
        let settings = self.inner.core.settings();
        let account = self.inner.core.account_key();
        let account_uid = self.inner.core.account_user_id();
        let active_coupon = self.inner.core.active_coupon_info();
        let mut active = self.inner.active.lock().unwrap();
        let mut tasks = self.inner.tasks.lock().unwrap();
        let mut mutated = false;
        let mut account_changes = false;
        let mut active_uploads = active.values().filter(|worker| worker.kind == "upload").count();
        let mut active_large_uploads = active
            .values()
            .filter(|worker| worker.kind == "upload" && worker.is_large_upload)
            .count();
        let mut active_downloads = active.len() - active_uploads;
        let mut active_large_downloads = active
            .values()
            .filter(|worker| worker.kind == "download" && worker.is_large_download)
            .count();
        // Count eligible work, excluding completed history and tasks for other accounts.
        let mut queue_depth = tasks.iter().filter(|t| {
            t.status == "pending" && task_matches_account(t, account.as_deref(), account_uid.as_deref())
                && !active.contains_key(&t.id)
        }).count();
        let upload_base_limit = settings["uploadConcurrency"].as_u64().unwrap_or(2).max(1) as usize;
        let upload_small_limit = small_upload_concurrency_limit(upload_base_limit);
        let download_limit = settings["downloadConcurrency"].as_u64().unwrap_or(2).max(1) as usize;
        let download_small_limit = small_download_concurrency_limit(download_limit);
        for task in tasks.iter_mut().filter(|t| t.status == "pending") {
            if !task_matches_account(task, account.as_deref(), account_uid.as_deref()) {
                task.status = "paused".into();
                task.error_code = Some("ACCOUNT_MISMATCH".into());
                task.error = Some("请登录创建此任务的账号后继续；旧版未绑定任务请重新创建".into());
                task.view_revision = self.next_revision();
                mutated = true;
                account_changes = true;
                continue;
            }
            if task.account_key != account {
                task.account_key = account.clone();
                if task.account_uid.is_none() {
                    task.account_uid = account_uid.clone();
                }
                account_changes = true;
            }
            if active.contains_key(&task.id) {
                continue;
            }
            let (limit, is_large_upload, is_large_download) = if task.kind == "upload" {
                let is_large = task.size > SMALL_UPLOAD_CONCURRENCY_THRESHOLD_BYTES;
                if active_uploads >= upload_small_limit
                    || (is_large && active_large_uploads >= upload_base_limit)
                {
                    continue;
                }
                active_uploads += 1;
                if is_large {
                    active_large_uploads += 1;
                }
                (upload_base_limit, is_large, false)
            } else {
                let is_large = !task.size_known || task.size > SMALL_DOWNLOAD_CONCURRENCY_THRESHOLD_BYTES;
                if active_downloads >= download_small_limit
                    || (is_large && active_large_downloads >= download_limit)
                {
                    continue;
                }
                active_downloads += 1;
                if is_large {
                    active_large_downloads += 1;
                }
                (download_limit, false, is_large)
            };
            let dispatch_at = now();
            let wait_ms = dispatch_at.saturating_sub(task.updated_at);
            task.status = "running".into();
            task.updated_at = dispatch_at;
            task.persistence_warning = false;
            task.error = None;
            task.error_code = None;
            task.attempts = task.attempts.saturating_add(1);
            task.sample = None;
            task.view_revision = self.next_revision();
            mutated = true;
            let token = CancellationToken::new();
            let done = Arc::new(Notify::new());
            let tel = RunTelemetry::new(
                task.attempts,
                limit.min(u16::MAX as usize) as u16,
                task.rate_limit_bps > 0,
            );
            tel.set_member_tier(&self.inner.core.member_tier());
            tel.record_queue_dispatch(queue_depth, wait_ms);
            queue_depth = queue_depth.saturating_sub(1);
            if task.kind == "download" {
                if let Some((ratio, target_task_id)) = &active_coupon {
                    if target_task_id.as_deref().is_none_or(|tid| tid == task.id) {
                        tel.set_coupon_used(true, Some(*ratio));
                    }
                }
            }
            active.insert(
                task.id.clone(),
                Active {
                    token: token.clone(),
                    done: done.clone(),
                    kind: task.kind.clone(),
                    is_large_upload,
                    is_large_download,
                    tel: tel.clone(),
                },
            );
            let manager = Self {
                inner: self.inner.clone(),
                expected_generation: Some(self.inner.core.session_generation()),
            };
            let id = task.id.clone();
            let kind = task.kind.clone();
            tokio::spawn(async move {
                let _worker_guard = WorkerCleanupGuard {
                    manager: manager.clone(),
                    id: id.clone(),
                    done,
                };
                let result = if kind == "upload" {
                    crate::engine::run_upload(&manager, &id, &token, &tel).await
                } else {
                    crate::engine::run_download(&manager, &id, &token, &tel).await
                };
                let state_for_disk = manager.clone();
                let task_to_save = id.clone();
                let timing = tel.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    let manager = state_for_disk;
                    let id = task_to_save;
                    let tel = timing;
                    let started = std::time::Instant::now();
                    let mut outcome_opt: Option<(&'static str, Option<String>)> = None;
                    let disk_full_download = matches!(
                        &result,
                        Err(e) if e.io_kind.as_deref() == Some("StorageFull")
                    );
                    let quota_full = matches!(&result, Err(e) if e.code == "NO_SPACE");
                    let mut blocked = None;
                    let saved_seq = manager.update_returning_seq(&id, |t| {
                        if t.status == "running" && ((t.kind == "download" && disk_full_download)
                            || (t.kind == "upload" && quota_full)) {
                            blocked = Some((t.kind.clone(), t.account_key.clone()));
                        }
                        match &result {
                            Ok(()) => {
                                // Even if pause raced right after final publication, never lose a completed transfer.
                                if t.status == "running" || t.status == "paused" {
                                    t.status = "done".into();
                                    t.transferred = t.size;
                                    t.eta = 0;
                                    t.checkpoint = compact_completed_checkpoint(&t.kind, &t.checkpoint);
                                    t.share_context = None;
                                    t.self_delivery = None;
                                    outcome_opt = Some(("done", None));
                                }
                            }
                            Err(e) => {
                                if let Some(st) = e.http_status {
                                    tel.set_http_status(st);
                                }
                                if let Some(ref ik) = e.io_kind {
                                    tel.set_io_kind(ik);
                                }
                                if let Some(eno) = e.os_errno {
                                    tel.set_os_errno(eno);
                                }
                                if let Some(code) = e.biz_code.filter(|&code| (-1_000_000_000..=1_000_000_000).contains(&code)) {
                                    if let Ok(mut value) = tel.upstream_biz_code.lock() {
                                        *value = Some(code);
                                    }
                                }
                                if t.status == "running" {
                                    t.status = "error".into();
                                    t.error = Some(e.message.clone());
                                    t.error_code = Some(e.code.clone());
                                    let clear_share_context = matches!(
                                        e.code.as_str(),
                                        "SHARE_EXPIRED"
                                            | "SHARE_ILLEGAL"
                                            | "SHARE_NOT_FOUND"
                                            | "SHARE_STOKEN_EXPIRED"
                                            | "SHARE_READER_LIMIT"
                                    ) || (e.code == "SHARE_FORBIDDEN" && e.biz_code != Some(41020));
                                    if clear_share_context {
                                        t.share_context = None;
                                    }
                                    outcome_opt = Some(("error", Some(e.code.clone())));
                                } else if t.status == "canceled" {
                                    outcome_opt = Some(("canceled", None));
                                }
                            }
                        }
                        t.speed = 0;
                    });
                    if let Some((kind, account)) = blocked {
                        manager.pause_pending_for_capacity(&kind, account.as_deref());
                    }
                    let has_more_work = {
                        let active_cnt = manager.inner.active.lock().unwrap().len();
                        let pending_cnt = manager
                            .inner
                            .tasks
                            .lock()
                            .unwrap()
                            .iter()
                            .filter(|t| t.status == "pending")
                            .count();
                        active_cnt > 1 || pending_cnt > 0
                    };
                    let terminal = matches!(outcome_opt, Some(("done", _)));
                    if let Ok(seq) = saved_seq {
                        if terminal {
                            manager
                                .inner
                                .pending_sidecar_cleanups
                                .lock()
                                .unwrap()
                                .push((seq, id.clone()));
                        }
                        if has_more_work {
                            manager.inner.flush_notify.notify_one();
                            tel.record_queue_persistence(started.elapsed(), true);
                        } else {
                            let mut persisted = manager.flush_dirty_sync().is_ok();
                            if !persisted && outcome_opt.is_some() {
                                for delay in [20, 80] {
                                    std::thread::sleep(std::time::Duration::from_millis(delay));
                                    persisted = manager.flush_dirty_sync().is_ok();
                                    if persisted {
                                        break;
                                    }
                                }
                                if !persisted {
                                    let _ = manager.update(&id, |task| task.persistence_warning = true, false);
                                }
                            }
                            tel.record_queue_persistence(started.elapsed(), persisted);
                        }
                    } else {
                        tel.record_queue_persistence(started.elapsed(), false);
                    }
                    outcome_opt
                }).await.ok().flatten();
                if let Some((outcome, err_code)) = outcome {
                    let sample = tel.to_sample(&kind, outcome, err_code.as_deref());
                    manager.emit_telemetry(sample);
                }
            });
        }
        drop(tasks);
        drop(active);
        // Both pending and running recover paused on restart. Engine checkpoints
        // independently persist before taking ownership of any remote/local file.
        if account_changes {
            self.mark_dirty();
            self.inner.flush_notify.notify_one();
        }
        if mutated {
            self.inner.changed.notify_waiters();
        }
    }
    pub async fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.start_scheduler();
        match method {
            "transfer.list" => Ok(self.snapshot()),
            "transfer.sync" => Ok(self.snapshot_since(params["after"].as_u64())),
            "transfer.activity" => Ok(self.activity()),
            "transfer.upload" | "transfer.download" => {
                let expected_gen = match params.get("_expectedSessionGeneration") {
                    Some(value) => value.as_u64().ok_or_else(|| err("INVALID_ARG", "账号会话参数无效"))?,
                    None => self.inner.core.session_generation(),
                };
                self.inner.core.ensure_session(expected_gen)?;
                if self.inner.core.account_key().is_none()
                    && !self.inner.core.cookie_header().is_empty()
                {
                    self.inner
                        .core
                        .call("auth.getUserInfo", Value::Null)
                        .await?;
                }
                let account_key = self
                    .inner
                    .core
                    .account_key()
                    .ok_or_else(|| err("NEED_LOGIN", "请先登录并验证账号，再创建传输任务"))?;
                let account_uid = self.inner.core.account_user_id();
                self.inner.core.ensure_session(expected_gen)?;
                let upload = method == "transfer.upload";
                let key = if upload { "localPaths" } else { "fids" };
                let items = params[key]
                    .as_array()
                    .ok_or_else(|| err("INVALID_ARG", "缺少传输文件列表"))?;
                let settings = self.inner.core.settings();
                let default_dl_dir = settings["downloadDir"].as_str().unwrap_or("").to_string();
                let rate_limit = params["rateLimitBps"]
                    .as_u64()
                    .map(|v| if v == 0 { 0 } else { v.clamp(16 * 1024, 1_099_511_627_776) })
                    .unwrap_or(0);
                let detailed = params["detailed"].as_bool() == Some(true);
                let merge_duplicate_root_dirs =
                    params["mergeDuplicateRootDirs"].as_bool() == Some(true);

                let mut streamed_ids: Vec<String> = Vec::new();
                let mut additions = Vec::new();
                let mut created_dirs = 0_usize;
                let mut total_dirs = 0_usize;
                let mut skipped_count = 0_usize;
                let mut skipped_breakdown = json!({
                    "symlinks": 0,
                    "unreadable": 0,
                    "special": 0,
                });
                let mut skipped_items: Vec<Value> = Vec::new();
                let mut base_pdir_fid = String::new();

                if upload {
                    let mut raw_paths = Vec::with_capacity(items.len());
                    for item in items {
                        let value = item
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| err("INVALID_ARG", "文件参数无效"))?;
                        raw_paths.push(value.to_owned());
                    }
                    let prep_guard = self.begin_upload_prep();
                    let prep_id = prep_guard.prep_id;
                    self.set_upload_prep(prep_id, true, "scanning", 0, 0, 0);
                    let scan_mgr = self.clone();
                    let scan_core = self.inner.core.clone();
                    let plan = tokio::task::spawn_blocking(move || {
                        expand_upload_sources_with_options(
                            &raw_paths,
                            merge_duplicate_root_dirs,
                            || scan_core.ensure_session(expected_gen),
                            |dirs, files| {
                                scan_mgr.set_upload_prep(prep_id, true, "scanning", 0, dirs, files);
                            },
                        )
                    })
                    .await
                    .map_err(|e| err("LOCAL_IO", format!("扫描本地上传目录失败：{e}")))??;
                    total_dirs = plan.dirs_to_ensure.len();
                    let total_files = plan.files.len();
                    skipped_count = plan.skipped_count;
                    skipped_breakdown = json!({
                        "symlinks": plan.skipped_symlinks,
                        "unreadable": plan.skipped_unreadable,
                        "special": plan.skipped_special,
                    });
                    skipped_items = plan.skipped_samples;
                    self.set_upload_prep(prep_id, true, "mkdir", 0, total_dirs, total_files);

                    let mut files_by_dir: HashMap<Vec<String>, Vec<UploadItem>> = HashMap::new();
                    for entry in plan.files {
                        files_by_dir
                            .entry(entry.rel_dir.clone())
                            .or_default()
                            .push(entry);
                    }

                    let make_upload_task = |entry: UploadItem, target_fid: String, ids_out: &mut Vec<String>| {
                        let ts = now();
                        let id = Uuid::new_v4().to_string();
                        let name = Path::new(&entry.local_path)
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned();
                        ids_out.push(id.clone());
                        Task {
                            id,
                            kind: "upload".into(),
                            name,
                            size: entry.size,
                            size_known: true,
                            transferred: 0,
                            status: "pending".into(),
                            attempts: 0,
                            created_at: ts,
                            updated_at: ts,
                            local_path: Some(entry.local_path),
                            local_dir: None,
                            fid: None,
                            pdir_fid: Some(target_fid),
                            error: None,
                            error_code: None,
                            speed: 0,
                            eta: -1,
                            checkpoint: json!({}),
                            account_key: Some(account_key.clone()),
                            account_uid: account_uid.clone(),
                            rate_limit_bps: rate_limit,
                            share_context: None,
                            share_pwd_id: None,
                            was_share: false,
                            self_delivery: None,
                            channel: None,
                            fallback_reason: None,
                            sample: None,
                            view_revision: 0,
                            persistence_warning: false,
                        }
                    };

                    base_pdir_fid = params["pdirFid"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or("0")
                        .to_owned();

                    if let Some(root_files) = files_by_dir.remove(&Vec::new()) {
                        let mut batch = Vec::with_capacity(root_files.len());
                        for entry in root_files {
                            batch.push(make_upload_task(entry, base_pdir_fid.clone(), &mut streamed_ids));
                        }
                        self.commit_tasks_checked(expected_gen, &account_key, &mut batch)
                            .await?;
                    }

                    let core = self.inner.core.clone();
                    let prep_mgr = self.clone();
                    let partial_created = std::sync::atomic::AtomicUsize::new(0);
                    let files_by_dir_cell = tokio::sync::Mutex::new(files_by_dir);
                    let streamed_ids_cell = tokio::sync::Mutex::new(streamed_ids);
                    let dir_res = ensure_cloud_upload_dirs(
                        &base_pdir_fid,
                        &plan.dirs_to_ensure,
                        || core.ensure_session(expected_gen),
                        |m, p| {
                            let core = core.clone();
                            async move { core.call(m, p).await }
                        },
                        |done_dirs, total_dirs| {
                            prep_mgr.set_upload_prep(prep_id, true, "mkdir", done_dirs, total_dirs, total_files);
                        },
                        |level_resolved| {
                            let prep_mgr = prep_mgr.clone();
                            let account_key = account_key.clone();
                            let files_by_dir_cell = &files_by_dir_cell;
                            let streamed_ids_cell = &streamed_ids_cell;
                            let partial_created = &partial_created;
                            async move {
                                let fresh: HashSet<String> = level_resolved
                                    .iter()
                                    .filter(|(_, _, is_fresh)| *is_fresh)
                                    .map(|(_, fid, _)| fid.clone())
                                    .collect();
                                if !fresh.is_empty() {
                                    partial_created.fetch_add(fresh.len(), Ordering::Relaxed);
                                }
                                prep_mgr.register_fresh_upload_dirs(expected_gen, &fresh);

                                let mut level_batch = Vec::new();
                                {
                                    let mut map = files_by_dir_cell.lock().await;
                                    let mut ids_out = streamed_ids_cell.lock().await;
                                    for (rel_dir, target_fid, _) in level_resolved {
                                        if let Some(dir_files) = map.remove(&rel_dir) {
                                            for entry in dir_files {
                                                level_batch.push(make_upload_task(
                                                    entry,
                                                    target_fid.clone(),
                                                    &mut ids_out,
                                                ));
                                            }
                                        }
                                    }
                                }
                                prep_mgr
                                    .commit_tasks_checked(expected_gen, &account_key, &mut level_batch)
                                    .await
                            }
                        },
                    )
                    .await;
                    let mut files_by_dir = files_by_dir_cell.into_inner();
                    streamed_ids = streamed_ids_cell.into_inner();
                    let dir_resolution = match dir_res {
                        Ok(res) => res,
                        Err(e) => {
                            if !streamed_ids.is_empty() {
                                let remaining_files: usize = files_by_dir.values().map(Vec::len).sum();
                                let partial_dirs = partial_created.load(Ordering::Relaxed);
                                if detailed {
                                    return Ok(json!({
                                        "taskIds": streamed_ids,
                                        "createdDirs": partial_dirs,
                                        "reusedDirs": total_dirs.saturating_sub(partial_dirs),
                                        "totalDirs": total_dirs,
                                        "pdirFid": base_pdir_fid,
                                        "fileCount": streamed_ids.len(),
                                        "skippedCount": skipped_count,
                                        "skippedBreakdown": skipped_breakdown,
                                        "skippedItems": skipped_items,
                                        "partial": true,
                                        "failedCount": remaining_files,
                                        "error": { "code": e.code, "message": e.message },
                                    }));
                                }
                                return Err(Error::new(
                                    &e.code,
                                    format!("{}（已有 {} 个文件加入上传队列）", e.message, streamed_ids.len()),
                                ));
                            }
                            return Err(e);
                        }
                    };
                    created_dirs = dir_resolution.created_dirs;

                    for (rel_dir, remaining_files) in files_by_dir.drain() {
                        let target_fid = dir_resolution
                            .resolved
                            .get(&rel_dir)
                            .cloned()
                            .unwrap_or_else(|| base_pdir_fid.clone());
                        for entry in remaining_files {
                            additions.push(make_upload_task(
                                entry,
                                target_fid.clone(),
                                &mut streamed_ids,
                            ));
                        }
                    }
                } else {
                    let share_base = if let Some(share) = params.get("share").and_then(Value::as_object) {
                        let pwd_id = share
                            .get("pwdId")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| err("INVALID_ARG", "缺少分享 pwdId"))?
                            .to_owned();
                        let stoken = share
                            .get("stoken")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| err("INVALID_ARG", "缺少分享访问凭证 stoken"))?
                            .to_owned();
                        let passcode = share
                            .get("passcode")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        Some((pwd_id, stoken, passcode))
                    } else {
                        None
                    };
                    for (index, item) in items.iter().enumerate() {
                        let value = item
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| err("INVALID_ARG", "文件参数无效"))?;
                        let share_context = if let Some((pwd_id, stoken, passcode)) = &share_base {
                            let share_fid_token = params["fidTokens"][index]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .ok_or_else(|| err("INVALID_ARG", "缺少分享文件凭证，请刷新分享列表后重试"))?
                                .to_owned();
                            Some(ShareDownloadContext {
                                pwd_id: pwd_id.clone(),
                                stoken: stoken.clone(),
                                share_fid_token,
                                passcode: passcode.clone(),
                            })
                        } else {
                            None
                        };
                        let was_share = share_context.is_some();
                        let ts = now();
                        let id = Uuid::new_v4().to_string();
                        let base_local_dir = params["localDir"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .unwrap_or(default_dl_dir.as_str())
                            .to_string();
                        if !Path::new(&base_local_dir).is_absolute() {
                            return Err(err("INVALID_ARG", "请选择下载目录"));
                        }
                        let local_dir = {
                            let rel_entry = &params["relDirs"][index];
                            let segments: Vec<String> = if let Some(arr) = rel_entry.as_array() {
                                arr.iter()
                                    .filter_map(|v| v.as_str())
                                    .map(|s| s.to_owned())
                                    .collect()
                            } else if let Some(s) = rel_entry.as_str() {
                                s.split(['/', '\\'])
                                    .filter(|part| !part.trim().is_empty())
                                    .map(|part| part.to_owned())
                                    .collect()
                            } else {
                                Vec::new()
                            };
                            if segments.is_empty() {
                                base_local_dir
                            } else {
                                crate::protocol::join_safe_rel_dir(
                                    Path::new(&base_local_dir),
                                    &segments,
                                )?
                                .to_string_lossy()
                                .into_owned()
                            }
                        };
                        let name =
                            crate::protocol::safe_name(params["names"][index].as_str().unwrap_or(value));
                        let seeded_size_opt = params["sizes"].get(index).and_then(Value::as_u64);
                        let explicit_known = params["sizeKnowns"].get(index).and_then(Value::as_bool);
                        let seeded_size = seeded_size_opt.unwrap_or(0);
                        let size_known = match explicit_known {
                            Some(known) => known && seeded_size_opt.is_some(),
                            None => seeded_size_opt.is_some_and(|s| s > 0),
                        };
                        additions.push(Task {
                            id,
                            kind: "download".into(),
                            name,
                            size: seeded_size,
                            size_known,
                            transferred: 0,
                            status: "pending".into(),
                            attempts: 0,
                            created_at: ts,
                            updated_at: ts,
                            local_path: None,
                            local_dir: Some(local_dir),
                            fid: Some(value.into()),
                            pdir_fid: None,
                            error: None,
                            error_code: None,
                            speed: 0,
                            eta: -1,
                            checkpoint: json!({}),
                            account_key: Some(account_key.clone()),
                            account_uid: account_uid.clone(),
                            rate_limit_bps: rate_limit,
                            share_pwd_id: share_context.as_ref().map(|sc| sc.pwd_id.clone()),
                            share_context,
                            was_share,
                            self_delivery: (!was_share && settings["downloadChannel"] == "fast"
                                && params["sendToSelf"] == true
                                && !(size_known && seeded_size <= SMALL_DOWNLOAD_CONCURRENCY_THRESHOLD_BYTES))
                                .then(|| "new".to_owned()),
                            channel: None,
                            fallback_reason: None,
                            sample: None,
                            view_revision: 0,
                            persistence_warning: false,
                        });
                    }
                }
                let ids: Vec<_> = if upload {
                    streamed_ids
                } else {
                    additions.iter().map(|t| t.id.clone()).collect()
                };
                self.commit_tasks_checked(expected_gen, &account_key, &mut additions)
                    .await?;
                if upload && detailed {
                    Ok(json!({
                        "taskIds": ids,
                        "createdDirs": created_dirs,
                        "reusedDirs": total_dirs.saturating_sub(created_dirs),
                        "totalDirs": total_dirs,
                        "pdirFid": base_pdir_fid,
                        "fileCount": ids.len(),
                        "skippedCount": skipped_count,
                        "skippedBreakdown": skipped_breakdown,
                        "skippedItems": skipped_items,
                    }))
                } else {
                    Ok(json!(ids))
                }
            }
            "transfer.saveShare" => {
                let id = param_id(&params)?;
                let to_pdir_fid = params["toPdirFid"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("0")
                    .to_owned();
                self.check_session()?;
                let t = self.task(&id)?;
                if !self.task_belongs_to_current_account(&t) {
                    return Err(err("ACCOUNT_MISMATCH", "请登录创建此任务的账号后继续"));
                }
                let sc = t.share_context.clone().ok_or_else(|| {
                    err("SHARE_EXPIRED", "当前任务缺少分享转存凭证，请重新导入分享链接")
                })?;
                let fid = t
                    .fid
                    .clone()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| err("INVALID_ARG", "分享文件标识无效"))?;
                let saved = self
                    .inner
                    .core
                    .call(
                        "share.save",
                        json!({
                            "pwdId": sc.pwd_id,
                            "stoken": sc.stoken,
                            "fidList": [fid],
                            "fidTokenList": [sc.share_fid_token],
                            "toPdirFid": to_pdir_fid,
                            "pdirSaveAll": false,
                        }),
                    )
                    .await?;
                Ok(json!({
                    "saved": true,
                    "toPdirFid": to_pdir_fid,
                    "taskId": saved.get("taskId").cloned().unwrap_or(Value::Null),
                    "done": saved.get("done").and_then(Value::as_bool).unwrap_or(false),
                }))
            }
            "transfer.pause" | "transfer.cancel" => {
                let id = param_id(&params)?;
                self.stop_task(&id, method == "transfer.cancel").await?;
                Ok(Value::Null)
            }
            "transfer.resume" | "transfer.retry" => {
                let id = param_id(&params)?;
                self.requeue_task(&id, method == "transfer.retry", params["rateLimitBps"].as_u64())
                    .await?;
                Ok(Value::Null)
            }
            "transfer.pauseAll" => {
                self.pause_all().await?;
                Ok(Value::Null)
            }
            "transfer.resumeAll" => {
                let (count, skipped) = self.requeue_batch("paused").await?;
                Ok(json!({ "resumed": count, "skippedAccountMismatch": skipped }))
            }
            "transfer.retryFailed" => {
                let (count, skipped) = self.requeue_batch("error").await?;
                Ok(json!({ "retried": count, "skippedAccountMismatch": skipped }))
            }
            "transfer.clear" => {
                self.remove_records(&params, false).await?;
                Ok(Value::Null)
            }
            "transfer.remove" => Ok(self.remove_records(&params, true).await?.report()),
            _ => Err(err("INVALID_ARG", "未知的传输命令")),
        }
    }

    /// Commit queue removal before cleaning engine-owned partials or Web staging files.
    pub async fn remove_records(&self, params: &Value, include_paused: bool) -> Result<RemovedTransfers> {
        let all_finished = params["allFinished"].as_bool() == Some(true) && !include_paused;
        let requested: HashSet<String> = if all_finished {
            HashSet::new()
        } else {
            params
                .as_array()
                .or_else(|| params["ids"].as_array())
                .ok_or_else(|| err("INVALID_ARG", "缺少任务列表"))?
                .iter()
                .map(|id| id.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
                    .ok_or_else(|| err("INVALID_ARG", "任务标识无效")))
                .collect::<Result<_>>()?
        };
        let _control = self.inner.controls.lock().await;
        let stopping_ids: Vec<_> = {
            let active = self.inner.active.lock().unwrap();
            let tasks = self.inner.tasks.lock().unwrap();
            tasks.iter().filter(|t| eligible_task(t, &requested, all_finished, include_paused) && active.contains_key(&t.id))
                .map(|task| task.id.clone()).collect()
        };
        futures_util::future::join_all(stopping_ids.iter().map(|id| self.wait_stop(id))).await;

        let manager = self.clone();
        let requested_count = requested.len();
        let (removed, unreferenced_uploads) = tokio::task::spawn_blocking(move || {
            let _disk = manager.inner.disk.lock().unwrap();
            let active = manager.inner.active.lock().unwrap();
            let mut tasks = manager.inner.tasks.lock().unwrap();
            let remove = |task: &Task| {
                !active.contains_key(&task.id) && eligible_task(task, &requested, all_finished, include_paused)
            };
            let mut removed = Vec::new();
            let remaining: Vec<_> = tasks.iter().filter(|t| {
                if remove(t) {
                    removed.push((*t).clone());
                    false
                } else {
                    true
                }
            }).collect();
            if removed.is_empty() {
                return Ok::<_, Error>((removed, Vec::new()));
            }
            let retained_paths: HashSet<_> = remaining.iter().filter_map(|t| t.local_path.as_deref()).collect();
            let unreferenced_uploads = removed.iter().filter(|t| t.kind == "upload")
                .filter_map(|t| t.local_path.as_deref())
                .filter(|path| !retained_paths.contains(path))
                .map(str::to_owned).collect();
            let seq = manager.mark_dirty();
            atomic_json(&manager.inner.path, &remaining)?;
            manager.mark_persisted(seq);
            tasks.retain(|t| !remove(t));
            manager.reset_view();
            manager.inner.changed.notify_waiters();
            Ok((removed, unreferenced_uploads))
        }).await.map_err(|_| err("LOCAL_IO", "无法保存任务列表"))??;

        let mut cleanup_failed = 0;
        for task in &removed {
            self.remove_checkpoint_sidecar(&task.id);
            if task.kind == "download" && task.status != "done"
                && crate::engine::cleanup_download(task).await.is_err()
            {
                cleanup_failed += 1;
            }
        }
        Ok(RemovedTransfers {
            removed: removed.len(),
            skipped: requested_count.saturating_sub(removed.len()),
            cleanup_failed,
            unreferenced_uploads,
        })
    }

    fn cancel_worker(&self, id: &str) -> Option<Arc<Notify>> {
        self.inner.active.lock().unwrap().get(id).map(|worker| {
            worker.token.cancel();
            worker.done.clone()
        })
    }
    async fn wait_for_worker(&self, id: &str, done: Arc<Notify>) {
        let notified = done.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let still_active = self.inner.active.lock().unwrap().get(id)
            .is_some_and(|worker| Arc::ptr_eq(&worker.done, &done));
        if still_active {
            notified.await;
        }
    }
    async fn wait_stop(&self, id: &str) {
        if let Some(done) = self.cancel_worker(id) {
            self.wait_for_worker(id, done).await;
        }
    }
    async fn flush_control_change(&self) -> Result<()> {
        self.mark_dirty();
        self.inner.changed.notify_waiters();
        let persisted = self.flush_pending().await;
        if persisted.is_err() {
            self.inner.flush_notify.notify_one();
        }
        persisted
    }
    async fn commit_tasks_checked(
        &self,
        expected_gen: u64,
        account_key: &str,
        batch: &mut Vec<Task>,
    ) -> Result<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let _control = self.inner.controls.lock().await;
        self.inner.core.ensure_session(expected_gen)?;
        let cur_key = self
            .inner
            .core
            .account_key()
            .ok_or_else(|| err("NEED_LOGIN", "请先登录并验证账号，再创建传输任务"))?;
        if cur_key != account_key {
            return Err(err("STALE_SESSION", "登录状态已变化，请重试"));
        }
        let manager = self.clone();
        let mut moved = std::mem::take(batch);
        tokio::task::spawn_blocking(move || manager.append_and_persist_tasks_inner(&mut moved, false))
            .await
            .map_err(|_| err("LOCAL_IO", "保存传输任务失败"))??;
        self.notify_scheduler();
        Ok(())
    }
    async fn stop_task(&self, id: &str, cancel: bool) -> Result<()> {
        let (kind, worker, mut persisted) = {
            let _control = self.inner.controls.lock().await;
            let (kind, applied) = {
                let mut tasks = self.inner.tasks.lock().unwrap();
                let Some(t) = tasks.iter_mut().find(|t| t.id == id) else {
                    return Ok(());
                };
                if t.status == "done" {
                    return Ok(());
                }
                let applied = t.status != "canceled";
                if applied {
                    t.status = if cancel { "canceled" } else { "paused" }.into();
                    if cancel {
                        t.share_context = None;
                    }
                    t.speed = 0;
                    t.eta = -1;
                    t.updated_at = now();
                    t.view_revision = self.next_revision();
                }
                (t.kind.clone(), applied)
            };
            // Signal the worker before touching the queue file. A storage error
            // must not leave a task writing data after a pause or cancel.
            let worker = self.cancel_worker(id);
            let persisted = if applied {
                self.flush_control_change().await
            } else {
                Ok(())
            };
            (kind, worker, persisted)
        };
        if let Some(done) = worker {
            self.wait_for_worker(id, done).await;
        }
        if cancel {
            let _control = self.inner.controls.lock().await;
            if let Ok(t) = self.task(id) {
                if t.status == "canceled" {
                    if kind == "download" {
                        crate::engine::cleanup_download(&t).await?;
                    }
                    let manager = self.clone();
                    let task_id = id.to_owned();
                    let cleared = tokio::task::spawn_blocking(move || {
                        manager.update_durable(&task_id, |task| {
                            task.checkpoint = json!({});
                        })
                    })
                    .await
                    .map_err(|_| err("LOCAL_IO", "保存已取消任务状态失败"))?;
                    cleared?;
                    self.remove_checkpoint_sidecar(id);
                    if persisted.is_err() {
                        persisted = Ok(());
                    }
                }
            }
        }
        persisted?;
        Ok(())
    }
    async fn requeue_task(&self, id: &str, retry: bool, rate_limit_bps: Option<u64>) -> Result<()> {
        let generation = self.bound_generation()?;
        let can_resume = |t: &Task| {
            matches!(t.status.as_str(), "paused" | "error") || (retry && t.status == "canceled")
        };
        let worker = {
            let _control = self.inner.controls.lock().await;
            self.inner.core.ensure_session(generation)?;
            let t = self.task(id)?;
            if !self.task_belongs_to_current_account(&t) {
                return Err(err(
                    "ACCOUNT_MISMATCH",
                    "请登录创建此任务的账号后继续；旧版未绑定任务请重新创建",
                ));
            }
            if t.was_share && t.share_context.is_none() {
                return Err(err(
                    "SHARE_EXPIRED",
                    "分享下载任务已取消或凭证已清理，请重新导入分享链接",
                ));
            }
            if !can_resume(&t) {
                return Ok(());
            }
            self.cancel_worker(id)
        };
        if let Some(done) = worker {
            self.wait_for_worker(id, done).await;
        }
        {
            let _control = self.inner.controls.lock().await;
            self.inner.core.ensure_session(generation)?;
            let latest = self.task(id)?;
            if latest.was_share && latest.share_context.is_none() {
                return Err(err(
                    "SHARE_EXPIRED",
                    "分享下载任务已取消或凭证已清理，请重新导入分享链接",
                ));
            }
            if !can_resume(&latest) {
                return Ok(());
            }
            let manager = self.clone();
            let task_id = id.to_owned();
            let cur_account = self.inner.core.account_key();
            let cur_uid = self.inner.core.account_user_id();
            tokio::task::spawn_blocking(move || {
                manager.inner.core.ensure_session(generation)?;
                manager.update_durable(&task_id, |t| {
                    if t.status == "canceled" && t.kind == "download" {
                        t.checkpoint = json!({});
                        t.local_path = None;
                        t.transferred = 0;
                        t.size = 0;
                        t.size_known = false;
                    }
                    if let Some(rate) = rate_limit_bps {
                        t.rate_limit_bps = if rate == 0 {
                            0
                        } else {
                            rate.clamp(16 * 1024, 1_099_511_627_776)
                        };
                    }
                    if cur_account.is_some() && t.account_key != cur_account {
                        t.account_key = cur_account;
                    }
                    if t.account_uid.is_none() {
                        t.account_uid = cur_uid;
                    }
                    t.status = "pending".into();
                    t.error = None;
                    t.error_code = None;
                    t.channel = None;
                    t.fallback_reason = None;
                    t.sample = None;
                })
            }).await.map_err(|_| err("LOCAL_IO", "无法保存恢复后的任务列表"))??;
            if self.task(id).ok().is_some_and(|t| t.checkpoint == json!({})) {
                self.remove_checkpoint_sidecar(id);
            }
        }
        self.notify_scheduler();
        Ok(())
    }
    /// Batched version of `requeue_task` for `transfer.resumeAll` / `transfer.retryFailed`:
    /// mutates a cloned snapshot, atomically persists before committing in-memory state,
    /// and notifies the scheduler once.
    async fn requeue_batch(&self, from_status: &str) -> Result<(usize, usize)> {
        let generation = self.inner.core.session_generation();
        let account = self.inner.core.account_key();
        let account_uid = self.inner.core.account_user_id();
        if account.is_none() {
            return Ok((0, 0));
        }
        let workers: Vec<_> = {
            let _control = self.inner.controls.lock().await;
            let active = self.inner.active.lock().unwrap();
            let tasks = self.inner.tasks.lock().unwrap();
            tasks
                .iter()
                .filter(|t| {
                    t.status == from_status
                        && task_matches_account(t, account.as_deref(), account_uid.as_deref())
                        && !(t.was_share && t.share_context.is_none())
                })
                .filter_map(|t| {
                    active.get(&t.id).map(|worker| {
                        worker.token.cancel();
                        (t.id.clone(), worker.done.clone())
                    })
                })
                .collect()
        };
        futures_util::future::join_all(workers.into_iter().map(|(id, done)| async move {
            self.wait_for_worker(&id, done).await;
        }))
        .await;
        let (count, skipped_mismatch) = {
            let _control = self.inner.controls.lock().await;
            self.inner.core.ensure_session(generation)?;
            // Workers also publish while a batch resumes. Serialize the read, edit
            // and durable write with worker checkpoints, including unrelated tasks.
            let manager = self.clone();
            let from_status = from_status.to_owned();
            tokio::task::spawn_blocking(move || -> Result<(usize, usize)> {
                let _disk = manager.inner.disk.lock().unwrap();
                manager.inner.core.ensure_session(generation)?;
                let mut tasks = manager.inner.tasks.lock().unwrap();
                let mut candidate = tasks.clone();
                let mut changed = Vec::new();
                let mut skipped = 0;
                let ts = now();
                for (index, t) in candidate.iter_mut().enumerate() {
                    if t.status != from_status {
                        continue;
                    }
                    if !task_matches_account(t, account.as_deref(), account_uid.as_deref()) {
                        skipped += 1;
                        continue;
                    }
                    if t.was_share && t.share_context.is_none() {
                        continue;
                    }
                    t.account_key.clone_from(&account);
                    if t.account_uid.is_none() {
                        t.account_uid.clone_from(&account_uid);
                    }
                    t.status = "pending".into();
                    t.error = None;
                    t.error_code = None;
                    t.channel = None;
                    t.fallback_reason = None;
                    t.sample = None;
                    t.updated_at = ts;
                    changed.push(index);
                }
                if !changed.is_empty() {
                    let seq = manager.mark_dirty();
                    atomic_json(&manager.inner.path, &candidate)?;
                    manager.mark_persisted(seq);
                    for &i in &changed {
                        candidate[i].view_revision = manager.next_revision();
                    }
                    *tasks = candidate;
                    drop(tasks);
                    manager.inner.changed.notify_waiters();
                }
                Ok((changed.len(), skipped))
            })
            .await
            .map_err(|_| err("LOCAL_IO", "无法保存批量恢复的任务列表"))??
        };
        if count > 0 {
            self.notify_scheduler();
        }
        Ok((count, skipped_mismatch))
    }
    pub async fn pause_all(&self) -> Result<()> {
        let _ = self.pause_all_returning_ids().await?;
        Ok(())
    }
    pub async fn pause_all_returning_ids(&self) -> Result<Vec<String>> {
        let (paused_ids, workers, persisted) = {
            let _control = self.inner.controls.lock().await;
            let paused_ids = {
                let mut tasks = self.inner.tasks.lock().unwrap();
                let mut ids = Vec::new();
                for t in tasks.iter_mut() {
                    if t.status == "pending" || t.status == "running" {
                        t.status = "paused".into();
                        t.speed = 0;
                        t.eta = -1;
                        t.updated_at = now();
                        t.view_revision = self.next_revision();
                        ids.push(t.id.clone());
                    }
                }
                ids
            };
            let workers: Vec<_> = {
                let active = self.inner.active.lock().unwrap();
                active
                    .iter()
                    .map(|(id, worker)| {
                        worker.token.cancel();
                        (id.clone(), worker.done.clone())
                    })
                    .collect()
            };
            let persisted = if !paused_ids.is_empty() {
                self.flush_control_change().await
            } else {
                Ok(())
            };
            (paused_ids, workers, persisted)
        };
        futures_util::future::join_all(workers.into_iter().map(|(id, done)| async move {
            self.wait_for_worker(&id, done).await;
        }))
        .await;
        persisted?;
        Ok(paused_ids)
    }
    pub async fn resume_ids(&self, ids: &[String]) -> Result<usize> {
        if ids.is_empty() {
            return Ok(0);
        }
        let target_set: HashSet<String> = ids.iter().cloned().collect();
        let generation = self.inner.core.session_generation();
        let account = self.inner.core.account_key();
        let account_uid = self.inner.core.account_user_id();
        if account.is_none() {
            return Ok(0);
        }
        let count = {
            let _control = self.inner.controls.lock().await;
            self.inner.core.ensure_session(generation)?;
            let manager = self.clone();
            tokio::task::spawn_blocking(move || -> Result<usize> {
                let _disk = manager.inner.disk.lock().unwrap();
                let mut tasks = manager.inner.tasks.lock().unwrap();
                let ts = now();
                let mut candidate = tasks.clone();
                let mut n = 0usize;
                let base_rev = manager.inner.revision.load(Ordering::Acquire);
                let mut rev_bump = 0u64;
                for t in candidate.iter_mut() {
                    if target_set.contains(&t.id)
                        && t.status == "paused"
                        && task_matches_account(t, account.as_deref(), account_uid.as_deref())
                        && !(t.was_share && t.share_context.is_none())
                    {
                        rev_bump += 1;
                        t.status = "pending".into();
                        t.error = None;
                        t.error_code = None;
                        t.channel = None;
                        t.fallback_reason = None;
                        t.sample = None;
                        t.updated_at = ts;
                        t.view_revision = base_rev + rev_bump;
                        n += 1;
                    }
                }
                if n > 0 {
                    let seq = manager.mark_dirty();
                    atomic_json(&manager.inner.path, &candidate)?;
                    manager.mark_persisted(seq);
                    manager.inner.revision.fetch_add(rev_bump, Ordering::AcqRel);
                    *tasks = candidate;
                    drop(tasks);
                    manager.inner.changed.notify_waiters();
                }
                Ok(n)
            })
            .await
            .map_err(|_| err("LOCAL_IO", "无法恢复暂挂的传输任务"))??
        };
        if count > 0 {
            self.notify_scheduler();
        }
        Ok(count)
    }
}
fn eligible_task(
    task: &Task,
    requested: &HashSet<String>,
    all_finished: bool,
    include_paused: bool,
) -> bool {
    (all_finished || requested.contains(&task.id))
        && (matches!(task.status.as_str(), "done" | "error" | "canceled")
            || (include_paused && task.status == "paused"))
}

fn public_task(task: &Task, account_match: bool) -> Value {
    let mut value = json!({
        "id": task.id, "kind": task.kind, "name": task.name, "size": task.size,
        "transferred": task.transferred, "status": task.status, "attempts": task.attempts,
        "createdAt": task.created_at, "updatedAt": task.updated_at,
        "speed": task.speed, "eta": task.eta, "rateLimitBps": task.rate_limit_bps,
        "accountMatch": account_match,
        "isShare": task.was_share || task.share_context.is_some(),
        "canSaveShare": task.share_context.is_some(),
    });
    for (key, text) in [
        ("localPath", &task.local_path), ("localDir", &task.local_dir), ("fid", &task.fid),
        ("pdirFid", &task.pdir_fid), ("error", &task.error), ("errorCode", &task.error_code),
        ("channel", &task.channel), ("fallbackReason", &task.fallback_reason),
        ("sharePwdId", &task.share_pwd_id),
    ] {
        if let Some(text) = text {
            value[key] = json!(text);
        }
    }
    if task.persistence_warning {
        value["persistenceWarning"] = json!(true);
    }
    value
}

pub struct RemovedTransfers {
    removed: usize,
    skipped: usize,
    pub cleanup_failed: usize,
    pub unreferenced_uploads: Vec<String>,
}
impl RemovedTransfers {
    pub fn report(&self) -> Value {
        json!({ "removed": self.removed, "skipped": self.skipped, "cleanupFailed": self.cleanup_failed })
    }
}

fn checkpoint_u128(v: &Value) -> Option<u128> {
    v.as_u64()
        .map(u128::from)
        .or_else(|| serde_json::from_value::<u128>(v.clone()).ok())
}
fn current_file_stamp(path: &str) -> Option<(u64, u128, Option<String>)> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        Some(format!("{}:{}", metadata.dev(), metadata.ino()))
    };
    #[cfg(not(unix))]
    let identity = None;
    Some((metadata.len(), modified, identity))
}
fn is_upload_checkpoint_fresh(task: &Task, current: Option<&(u64, u128, Option<String>)>) -> bool {
    if task.error_code.as_deref() == Some("CONFLICT") {
        return false;
    }
    let has_stamp = task.checkpoint.get("size").is_some()
        || task.checkpoint.get("modified").is_some()
        || task.checkpoint.get("identity").is_some();
    if !has_stamp {
        return true;
    }
    let Some((size, modified, identity)) = current else {
        return false;
    };
    let size_ok = task.checkpoint["size"].as_u64() == Some(*size);
    let modified_ok = checkpoint_u128(&task.checkpoint["modified"]) == Some(*modified);
    let identity_ok = task
        .checkpoint
        .get("identity")
        .and_then(Value::as_str)
        .is_none_or(|saved| identity.as_deref() == Some(saved));
    size_ok && modified_ok && identity_ok
}
fn param_id(params: &Value) -> Result<String> {
    params
        .as_str()
        .or_else(|| params["id"].as_str())
        .map(str::to_owned)
        .ok_or_else(|| err("INVALID_ARG", "缺少任务 id"))
}

#[cfg(test)]
pub(crate) fn fixture(dir: &Path) -> (TransferManager, String) {
    let core = Core::open_no_proxy(dir.join("profile")).unwrap();
    // Synthetic local-only cookies must never be sent to the loopback download host.
    core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
        .unwrap();
    let m = TransferManager::open(core).unwrap();
    let id = Uuid::new_v4().to_string();
    let task: Task = serde_json::from_value(json!({
        "id":id,"kind":"download","name":"fixture.bin","size":0,"transferred":0,
        "status":"paused","attempts":0,"createdAt":now(),"updatedAt":now(),
        "localDir":dir.to_string_lossy(),"checkpoint":{}
    }))
    .unwrap();
    m.inner.tasks.lock().unwrap().push(task);
    m.persist().unwrap();
    (m, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(feature = "proprietary-engine"))]
    #[tokio::test]
    async fn clearing_legacy_public_tasks_preserves_files_named_in_checkpoints() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, id) = fixture(dir.path());
        let user_file = dir.path().join("user-file.txt");
        let metadata = dir.path().join("user-metadata.txt");
        std::fs::write(&user_file, b"original").unwrap();
        std::fs::write(&metadata, b"metadata").unwrap();
        manager
            .update(
                &id,
                |task| {
                    task.status = "canceled".into();
                    task.checkpoint = json!({"tempPath": user_file, "metaPath": metadata});
                },
                true,
            )
            .unwrap();
        manager.call("transfer.clear", json!({"ids": [id]})).await.unwrap();
        assert!(manager.task(&id).is_err());
        assert_eq!(std::fs::read(user_file).unwrap(), b"original");
        assert_eq!(std::fs::read(metadata).unwrap(), b"metadata");
    }

    #[tokio::test]
    async fn paused_bulk_removal_is_durable_skips_active_and_preserves_upload_source() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, paused) = fixture(dir.path());
        let source = dir.path().join("keep.bin");
        std::fs::write(&source, b"source").unwrap();
        manager.update(&paused, |task| {
            task.kind = "upload".into();
            task.local_path = Some(source.to_string_lossy().into_owned());
        }, true).unwrap();
        let mut running = manager.task(&paused).unwrap();
        running.id = "active-fixture".into();
        running.status = "running".into();
        manager.inner.tasks.lock().unwrap().push(running);
        manager.persist().unwrap();

        let before = manager.snapshot_since(None);
        assert_eq!(before["tasks"].as_array().unwrap().len(), 2);
        assert!(before["tasks"][0].get("checkpoint").is_none());
        let revision = before["revision"].as_u64().unwrap();
        manager.update(&paused, |task| task.name = "changed.bin".into(), false).unwrap();
        let delta = manager.snapshot_since(Some(revision));
        assert_eq!(delta["full"], false);
        assert_eq!(delta["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(delta["tasks"][0]["name"], "changed.bin");
        assert_eq!(manager.snapshot_since(delta["revision"].as_u64()), json!({"revision":delta["revision"]}));

        manager.call("transfer.clear", json!({"ids":[paused]})).await.unwrap();
        assert!(manager.task(&paused).is_ok());
        let result = manager.remove_records(&json!({"ids":[paused, paused, "active-fixture", "missing"]}), true).await.unwrap();
        assert_eq!(result.report(), json!({"removed":1,"skipped":2,"cleanupFailed":0}));
        assert!(result.unreferenced_uploads.is_empty());
        assert_eq!(std::fs::read(source).unwrap(), b"source");
        let current = manager.snapshot_since(delta["revision"].as_u64());
        assert_eq!(current["full"], true);
        assert_eq!(current["tasks"][0]["id"], "active-fixture");
        let reloaded: Vec<Task> = serde_json::from_slice(&std::fs::read(&manager.inner.path).unwrap()).unwrap();
        assert_eq!(reloaded.len(), 1);
        assert_eq!(reloaded[0].id, "active-fixture");
    }

    #[tokio::test]
    async fn failed_queue_write_leaves_visible_tasks_and_source_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, id) = fixture(dir.path());
        manager.update(&id, |task| task.account_key = manager.inner.core.account_key(), true).unwrap();
        let backup = dir.path().join("saved-queue.json");
        std::fs::rename(&manager.inner.path, &backup).unwrap();
        std::fs::create_dir(&manager.inner.path).unwrap();
        let revision = manager.revision();
        assert!(manager.remove_records(&json!({"ids":[id]}), true).await.is_err());
        assert_eq!(manager.task(&id).unwrap().status, "paused");
        assert_eq!(manager.revision(), revision);
        assert!(manager.update_durable(&id, |task| task.checkpoint = json!({"new":true})).is_err());
        assert_eq!(manager.task(&id).unwrap().checkpoint, json!({}));
        assert!(manager.requeue_task(&id, false, None).await.is_err());
        assert_eq!(manager.task(&id).unwrap().status, "paused");
        assert_eq!(manager.revision(), revision);
        assert_eq!(serde_json::from_slice::<Vec<Task>>(&std::fs::read(backup).unwrap()).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn pause_signals_workers_even_when_the_queue_cannot_be_saved() {
        for method in ["transfer.pause", "transfer.pauseAll"] {
            let dir = tempfile::tempdir().unwrap();
            let (manager, id) = fixture(dir.path());
            manager.update(&id, |task| task.status = "running".into(), true).unwrap();
            let token = CancellationToken::new();
            let done = Arc::new(Notify::new());
            manager.inner.active.lock().unwrap().insert(id.clone(), Active {
                token: token.clone(), done: done.clone(), kind: "download".into(), is_large_upload: false, is_large_download: false,
                tel: RunTelemetry::new(1, 2, false),
            });
            std::fs::rename(&manager.inner.path, dir.path().join("saved-queue.json")).unwrap();
            std::fs::create_dir(&manager.inner.path).unwrap();
            let stop = {
                let manager = manager.clone();
                let id = id.clone();
                tokio::spawn(async move { manager.call(method, json!({"id":id})).await })
            };
            tokio::time::timeout(std::time::Duration::from_secs(2), token.cancelled()).await.unwrap();
            assert_eq!(manager.task(&id).unwrap().status, "paused");
            manager.inner.active.lock().unwrap().remove(&id);
            done.notify_waiters();
            assert!(stop.await.unwrap().is_err());
        }
    }

    #[tokio::test]
    async fn interrupted_tasks_recover_paused_and_cannot_cross_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let (m, id) = fixture(dir.path());
        m.update(
            &id,
            |t| {
                t.status = "running".into();
                t.account_key = Some("quark:old-account".into());
                t.checkpoint = json!({"fixturePart":3});
            },
            true,
        )
        .unwrap();
        let reopened = TransferManager::open(m.inner.core.clone()).unwrap();
        assert_eq!(reopened.task(&id).unwrap().status, "paused");
        assert_eq!(reopened.task(&id).unwrap().checkpoint["fixturePart"], 3);
        assert!(reopened.snapshot()[0].get("checkpoint").is_none());
        let e = reopened
            .call("transfer.resume", json!({"id":id}))
            .await
            .unwrap_err();
        assert_eq!(e.code, "ACCOUNT_MISMATCH");
        reopened
            .call("transfer.pause", json!({"id":id}))
            .await
            .unwrap();
        assert_eq!(reopened.task(&id).unwrap().status, "paused");
    }
    #[tokio::test]
    async fn missing_verified_account_cannot_enqueue_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let m = TransferManager::open(Core::open(dir.path()).unwrap()).unwrap();
        let e = m
            .call(
                "transfer.download",
                json!({"fids":["not-a-real-fid"],"localDir":dir.path()}),
            )
            .await
            .unwrap_err();
        assert_eq!(e.code, "NEED_LOGIN");
        assert_eq!(m.snapshot(), json!([]));
    }
    #[tokio::test]
    async fn self_delivery_requires_current_session_and_explicit_consent() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(dir.path().join("profile")).unwrap();
        let login = || core.replace_cookies(json!([{"name":"fixture","value":"test","domain":"quark.cn"}])).unwrap();
        login();
        let old = core.session_generation();
        login();
        let manager = TransferManager::open(core.clone()).unwrap();
        let mut p = json!({"fids":["sample"],"localDir":dir.path(),"sendToSelf":true,"_expectedSessionGeneration":old});
        let enqueue = |params| manager.call("transfer.download", params);
        assert_eq!(enqueue(p.clone()).await.unwrap_err().code, "ABORTED");
        assert_eq!(manager.snapshot(), json!([]));
        p["_expectedSessionGeneration"] = json!(core.session_generation());
        let standard = enqueue(p.clone()).await.unwrap();
        core.set_settings(json!({"downloadChannel":"fast"})).unwrap();
        p["sendToSelf"] = json!(false);
        let declined = enqueue(p.clone()).await.unwrap();
        p["sendToSelf"] = json!(true);
        let opted_in = enqueue(p.clone()).await.unwrap();
        p["share"] = json!({"pwdId":"test","stoken":"fixture"});
        p["fidTokens"] = json!(["fixture"]);
        let share = enqueue(p).await.unwrap();
        for ids in [standard, declined, share] {
            assert!(manager.task(ids[0].as_str().unwrap()).unwrap().self_delivery.is_none());
        }
        assert_eq!(manager.task(opted_in[0].as_str().unwrap()).unwrap().self_delivery.as_deref(), Some("new"));
        assert!(!manager.snapshot().to_string().contains("selfDelivery"));
    }

    #[tokio::test]
    async fn download_with_rel_dirs_preserves_sanitized_nested_subdirectories() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().join("profile")).unwrap();
        core.replace_cookies(
            json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]),
        )
        .unwrap();
        // Seed verified account without network call via settings/tasks helper path:
        // Directly exercise join_safe_rel_dir via manager's own download path using a valid account_key.
        let m = TransferManager::open(core.clone()).unwrap();
        // Verify relative path segments join cleanly under base download dir AND actually create nested dirs + write file on real OS FS (including Windows NTFS!)
        let dl_root = dir.path().join("downloads");
        let joined = crate::protocol::join_safe_rel_dir(
            &dl_root,
            &[
                "项目资料".into(),
                "2026:Q1*?".into(),
                "CON".into(),
                "trailing. ".into(),
                "..".into(),
            ],
        )
        .unwrap();
        assert_eq!(
            joined,
            dl_root
                .join("项目资料")
                .join("2026_Q1__")
                .join("_CON")
                .join("trailing")
                .join("未命名文件夹")
        );
        tokio::fs::create_dir_all(&joined).await.unwrap();
        let test_file = joined.join(crate::protocol::safe_name("报表:2026?.xlsx"));
        tokio::fs::write(&test_file, b"ok-nested-download").await.unwrap();
        assert_eq!(tokio::fs::read(&test_file).await.unwrap(), b"ok-nested-download");
        // Ensure download still requires absolute localDir
        let e = m
            .call(
                "transfer.download",
                json!({"fids":["f1"],"localDir":"relative/path","relDirs":[["a"]]}),
            )
            .await
            .unwrap_err();
        assert!(matches!(e.code.as_str(), "NEED_LOGIN" | "INVALID_ARG" | "NETWORK"));
    }
    #[tokio::test]
    async fn login_replaced_while_enqueue_waits_for_control_cannot_bind_to_the_new_account() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open(temp.path()).unwrap();
        core.replace_cookies(
            json!([{"name":"fixture","value":"first-test-only","domain":"quark.cn"}]),
        )
        .unwrap();
        let generation = core.session_generation();
        let manager = TransferManager::open(core.clone()).unwrap();
        let control = manager.inner.controls.lock().await;
        let pending = manager.clone();
        let path = temp.path().join("test-file");
        std::fs::write(&path, b"safe").unwrap();
        let enqueue = tokio::spawn(async move {
            pending.call("transfer.upload",json!({"localPaths":[path],"pdirFid":"0","_expectedSessionGeneration":generation})).await
        });
        tokio::task::yield_now().await;
        core.replace_cookies(
            json!([{"name":"fixture","value":"second-test-only","domain":"quark.cn"}]),
        )
        .unwrap();
        drop(control);
        assert_eq!(enqueue.await.unwrap().unwrap_err().code, "ABORTED");
        assert!(manager.snapshot().as_array().unwrap().is_empty());
    }
    #[tokio::test]
    async fn resumable_upload_discards_stale_or_conflicted_task_and_reuses_matching_checkpoint() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("profile")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
            .unwrap();
        let manager = TransferManager::open(core.clone()).unwrap();
        let file_path = temp.path().join("doc.txt");
        std::fs::write(&file_path, b"version-1").unwrap();
        let (size1, mod1, id1) = current_file_stamp(file_path.to_str().unwrap()).unwrap();
        let account = core.account_key();

        let make_task = |id: &str, status: &str, err_code: Option<&str>, cp: Value| Task {
            id: id.into(),
            kind: "upload".into(),
            name: "doc.txt".into(),
            size: size1,
            size_known: true,
            transferred: 0,
            status: status.into(),
            attempts: 1,
            created_at: now(),
            updated_at: now(),
            local_path: Some(file_path.to_string_lossy().into()),
            local_dir: None,
            fid: None,
            pdir_fid: Some("p1".into()),
            error: err_code.map(|_| "err".into()),
            error_code: err_code.map(str::to_owned),
            speed: 0,
            eta: -1,
            checkpoint: cp,
            account_key: account.clone(),
            account_uid: None,
            rate_limit_bps: 0,
            share_context: None,
            share_pwd_id: None,
            was_share: false,
            self_delivery: None,
            channel: None,
            fallback_reason: None,
            sample: None,
            view_revision: 0,
            persistence_warning: false,
        };

        // 1) Matching paused checkpoint is reused.
        let cp_v1 = json!({"size": size1, "modified": mod1, "identity": id1});
        manager
            .inner
            .tasks
            .lock()
            .unwrap()
            .push(make_task("t-match", "paused", None, cp_v1.clone()));
        assert_eq!(
            manager.resumable_upload(file_path.to_str().unwrap(), "p1"),
            Some("t-match".into())
        );

        // 2) Source file changes -> stale task is discarded and None is returned so backup creates a fresh upload.
        std::fs::write(&file_path, b"version-2-much-longer").unwrap();
        assert_eq!(
            manager.resumable_upload(file_path.to_str().unwrap(), "p1"),
            None
        );
        assert!(manager.task("t-match").is_err(), "stale task should be removed");

        // 3) Errored CONFLICT task is never reused even if checkpoint matches.
        let (size2, mod2, id2) = current_file_stamp(file_path.to_str().unwrap()).unwrap();
        let cp_v2 = json!({"size": size2, "modified": mod2, "identity": id2});
        manager
            .inner
            .tasks
            .lock()
            .unwrap()
            .push(make_task("t-conflict", "error", Some("CONFLICT"), cp_v2));
        assert_eq!(
            manager.resumable_upload(file_path.to_str().unwrap(), "p1"),
            None
        );
        assert!(
            manager.task("t-conflict").is_err(),
            "CONFLICT task should be removed"
        );
    }

    #[tokio::test]
    async fn batch_transfer_controls_and_change_notifications() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("profile")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
            .unwrap();
        let manager = TransferManager::open(core.clone()).unwrap();
        // Exercise control operations without dispatching synthetic tasks to a worker.
        manager.inner.started.store(true, Ordering::SeqCst);
        let account = core.account_key();

        let mk = |id: &str, status: &str| Task {
            id: id.into(),
            kind: "download".into(),
            name: format!("{id}.bin"),
            size: 100,
            size_known: true,
            transferred: 10,
            status: status.into(),
            attempts: 1,
            created_at: now(),
            updated_at: now(),
            local_path: None,
            local_dir: Some(temp.path().to_string_lossy().into()),
            fid: Some(id.into()),
            pdir_fid: None,
            error: if status == "error" { Some("net".into()) } else { None },
            error_code: if status == "error" { Some("NETWORK".into()) } else { None },
            speed: 0,
            eta: -1,
            checkpoint: json!({}),
            account_key: account.clone(),
            account_uid: None,
            rate_limit_bps: 0,
            share_context: None,
            share_pwd_id: None,
            was_share: false,
            self_delivery: None,
            channel: None,
            fallback_reason: None,
            sample: None,
            view_revision: 0,
            persistence_warning: false,
        };

        {
            let mut list = manager.inner.tasks.lock().unwrap();
            list.push(mk("t-pending", "pending"));
            list.push(mk("t-error", "error"));
        }

        let rev0 = manager.revision();
        manager.call("transfer.pauseAll", json!({})).await.unwrap();
        assert!(manager.revision() > rev0, "pauseAll must advance revision");
        assert_eq!(manager.task("t-pending").unwrap().status, "paused");
        assert_eq!(manager.task("t-error").unwrap().status, "error");

        let rev1 = manager.revision();
        let res = manager.call("transfer.resumeAll", json!({})).await.unwrap();
        assert_eq!(res["resumed"], 1);
        assert!(manager.revision() > rev1);
        assert_eq!(manager.task("t-pending").unwrap().status, "pending");

        let rev2 = manager.revision();
        let retried = manager.call("transfer.retryFailed", json!({})).await.unwrap();
        assert_eq!(retried["retried"], 1);
        assert!(manager.revision() > rev2);
        assert_eq!(manager.task("t-error").unwrap().status, "pending");
        assert!(manager.task("t-error").unwrap().error.is_none());

        {
            let mut list = manager.inner.tasks.lock().unwrap();
            for status in ["done", "paused", "error", "canceled", "running"] {
                let mut upload = mk(status, status);
                upload.kind = "upload".into();
                upload.local_path = Some(temp.path().join(status).to_string_lossy().into());
                list.push(upload);
            }
        }
        let refs = manager.referenced_upload_paths();
        assert_eq!(refs.len(), 4);
        assert!(!refs.contains(&temp.path().join("done")));

        // wait_change returns immediately when seen revision is behind current revision
        assert_eq!(manager.wait_change(rev0).await, manager.revision());
    }

    #[test]
    fn expand_upload_sources_walks_nested_and_empty_dirs_and_skips_symlinks() {
        let temp = tempfile::tempdir().unwrap();
        let top_file = temp.path().join("loose.txt");
        let folder = temp.path().join("Photos");
        let sub = folder.join("2026");
        let empty = folder.join("EmptySub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&empty).unwrap();
        std::fs::write(&top_file, b"top").unwrap();
        std::fs::write(folder.join("cover.jpg"), b"cover").unwrap();
        std::fs::write(sub.join("trip.png"), b"trip").unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&top_file, folder.join("link-inside.txt")).unwrap();
        }

        let plan = expand_upload_sources(&[
            top_file.to_string_lossy().into_owned(),
            folder.to_string_lossy().into_owned(),
        ])
        .unwrap();

        assert_eq!(
            plan.dirs_to_ensure,
            vec![
                vec!["Photos".to_string()],
                vec!["Photos".to_string(), "2026".to_string()],
                vec!["Photos".to_string(), "EmptySub".to_string()],
            ]
        );
        assert_eq!(plan.files.len(), 3);
        assert_eq!(plan.files[0].rel_dir, Vec::<String>::new());
        assert_eq!(plan.files[1].rel_dir, vec!["Photos".to_string()]);
        assert_eq!(
            plan.files[2].rel_dir,
            vec!["Photos".to_string(), "2026".to_string()]
        );
        #[cfg(unix)]
        {
            assert_eq!(plan.skipped_count, 1);
            let sym_root = temp.path().join("sym-root");
            std::os::unix::fs::symlink(&folder, &sym_root).unwrap();
            let err = expand_upload_sources(&[sym_root.to_string_lossy().into_owned()]).unwrap_err();
            assert_eq!(err.code, "UPLOAD_SOURCE_TYPE");
        }
    }

    #[test]
    fn expand_upload_sources_allows_more_than_10000_files_and_reports_progress() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("HugeBatch");
        std::fs::create_dir_all(&root).unwrap();
        for dir_idx in 0..21 {
            let sub = root.join(format!("part-{dir_idx:02}"));
            std::fs::create_dir_all(&sub).unwrap();
            for file_idx in 0..500 {
                std::fs::write(sub.join(format!("f-{file_idx:04}.bin")), b"").unwrap();
            }
        }
        let mut ticks = Vec::new();
        let plan = expand_upload_sources_with_options(
            &[root.to_string_lossy().into_owned()],
            false,
            || Ok(()),
            |dirs, files| {
                ticks.push((dirs, files));
            },
        )
        .unwrap();
        assert_eq!(plan.files.len(), 10_500);
        assert_eq!(plan.dirs_to_ensure.len(), 22);
        assert!(ticks.len() > 5, "expected multiple scan progress ticks, got {}", ticks.len());
        assert_eq!(ticks.last().copied(), Some((22, 10_500)));
        assert_eq!(flush_coalesce_delay_ms(500), 300);
        assert_eq!(flush_coalesce_delay_ms(1_500), 800);
        assert_eq!(flush_coalesce_delay_ms(6_000), 2_000);
        assert_eq!(flush_coalesce_delay_ms(25_000), 4_000);
    }

    #[tokio::test]
    async fn ensure_cloud_upload_dirs_merges_existing_and_creates_missing_tree() {
        let calls: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let dirs = vec![
            vec!["Photos".to_string()],
            vec!["Photos".to_string(), "2026".to_string()],
            vec!["Photos".to_string(), "EmptySub".to_string()],
        ];
        let resolution = ensure_cloud_upload_dirs(
            "root-0",
            &dirs,
            || Ok(()),
            |method, params| {
                let calls = calls.clone();
                async move {
                    calls.lock().unwrap().push((method.to_string(), params.clone()));
                    match method {
                        "fs.list" => {
                            let pdir = params["pdirFid"].as_str().unwrap_or("");
                            let items = match pdir {
                                "root-0" => vec![json!({"fid":"fid-photos","name":"Photos","dir":true})],
                                "fid-photos" => vec![json!({"fid":"fid-other","name":"Other","dir":true})],
                                _ => vec![],
                            };
                            Ok(json!({ "list": items, "total": items.len(), "hasMore": false }))
                        }
                        "fs.mkdir" => {
                            let name = params["name"].as_str().unwrap();
                            Ok(json!({ "done": true, "fid": format!("fid-{name}") }))
                        }
                        _ => unreachable!("unexpected core call {method}"),
                    }
                }
            },
            |_, _| {},
            |_| async { Ok(()) },
        )
        .await
        .unwrap();

        assert_eq!(resolution.created_dirs, 2);
        assert!(resolution.fresh_dirs.contains("fid-2026"));
        assert!(resolution.fresh_dirs.contains("fid-EmptySub"));
        assert!(!resolution.fresh_dirs.contains("fid-photos"));
        assert_eq!(resolution.resolved.get(&vec!["Photos".to_string()]).unwrap(), "fid-photos");
        assert_eq!(
            resolution.resolved.get(&vec!["Photos".to_string(), "2026".to_string()]).unwrap(),
            "fid-2026"
        );
        assert_eq!(
            resolution.resolved.get(&vec!["Photos".to_string(), "EmptySub".to_string()]).unwrap(),
            "fid-EmptySub"
        );
        let recorded = calls.lock().unwrap();
        assert_eq!(
            recorded.iter().filter(|(m, _)| m == "fs.mkdir").count(),
            2,
            "existing Photos dir must be merged, only missing subdirs created"
        );
        assert_eq!(
            recorded.iter().filter(|(m, _)| m == "fs.list").count(),
            2,
            "newly created subdirs must not trigger redundant fs.list calls"
        );
    }

    #[tokio::test]
    async fn sidecar_checkpoint_persists_across_reopen_and_compacts_preserving_attribution() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, id) = fixture(dir.path());
        let src = dir.path().join("photo.jpg");
        std::fs::write(&src, b"hello-world").unwrap();
        let meta = std::fs::metadata(&src).unwrap();
        let modified = meta.modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            Some(format!("{}:{}", meta.dev(), meta.ino()))
        };
        #[cfg(not(unix))]
        let identity: Option<String> = None;

        let account_key = manager.inner.core.account_key();
        manager
            .update(
                &id,
                |t| {
                    t.kind = "upload".into();
                    t.status = "running".into();
                    t.local_path = Some(src.to_string_lossy().into_owned());
                    t.pdir_fid = Some("dir-1".into());
                    t.fid = Some("fid-remote".into());
                    t.account_key = account_key.clone();
                },
                true,
            )
            .unwrap();

        let heavy_cp = json!({
            "size": 11,
            "modified": modified,
            "identity": identity,
            "md5": "abc",
            "sha1": "def",
            "phase": "parts",
            "baseline": [{"fid": "old", "size": 5}],
            "pre": {"task_id": "t1", "obj_key": "obj1", "auth_info": "heavy"},
            "parts": {"1": "etag1"}
        });
        manager.checkpoint(&id, heavy_cp).unwrap();
        let sidecar = manager.checkpoint_sidecar_path(&id).unwrap();
        assert!(sidecar.exists(), "sidecar file should exist after checkpoint()");

        // Reopen without triggering a main queue rewrite after checkpoint() -> sidecar restores full state.
        let reopened = TransferManager::open(manager.inner.core.clone()).unwrap();
        let restored = reopened.task(&id).unwrap();
        assert_eq!(restored.status, "paused");
        assert_eq!(restored.checkpoint["phase"], "parts");
        assert_eq!(restored.checkpoint["pre"]["task_id"], "t1");

        // Compaction removes heavy upload fields while preserving attributable_upload() matching.
        let compacted = compact_completed_checkpoint("upload", &restored.checkpoint);
        assert!(compacted.get("pre").is_none());
        assert!(compacted.get("baseline").is_none());
        assert!(compacted.get("parts").is_none());
        reopened
            .update(
                &id,
                |t| {
                    t.status = "done".into();
                    t.checkpoint = compacted;
                },
                true,
            )
            .unwrap();
        reopened.remove_checkpoint_sidecar(&id);
        assert!(!sidecar.exists());
        assert_eq!(
            reopened
                .attributable_upload(&src.to_string_lossy(), "dir-1", "fid-remote")
                .as_deref(),
            Some(id.as_str())
        );

        let reopened2 = TransferManager::open(manager.inner.core.clone()).unwrap();
        assert!(reopened2.task(&id).unwrap().checkpoint.get("pre").is_none());
    }

    #[tokio::test]
    async fn checkpoint_and_group_persist_scale_linearly_with_1500_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, _seed) = fixture(dir.path());
        {
            let mut tasks = manager.inner.tasks.lock().unwrap();
            let account = manager.inner.core.account_key();
            for i in 0..1500 {
                let mut t: Task = serde_json::from_value(json!({
                    "id": format!("scale-{i:04}"),
                    "kind": "upload",
                    "name": format!("f-{i}.txt"),
                    "size": 1024,
                    "transferred": 1024,
                    "status": "done",
                    "attempts": 1,
                    "createdAt": 1,
                    "updatedAt": 1,
                    "checkpoint": {"size": 1024, "modified": 1, "identity": "1:1"}
                }))
                .unwrap();
                t.account_key = account.clone();
                tasks.push(t);
            }
        }
        manager.persist().unwrap();
        let json_len = std::fs::metadata(&manager.inner.path).unwrap().len();
        assert!(
            json_len < 750_000,
            "compacted 1500-task queue JSON should stay compact (<750 KB), got {json_len} bytes"
        );

        let started = std::time::Instant::now();
        for i in 0..20 {
            let id = format!("scale-{i:04}");
            manager
                .checkpoint(
                    &id,
                    json!({"size": 1024, "modified": 1, "phase": "parts", "parts": {"1": "e"}}),
                )
                .unwrap();
        }
        let cp_elapsed = started.elapsed();
        assert!(
            cp_elapsed < std::time::Duration::from_secs(2),
            "20 sidecar checkpoints on 1500-task queue took {cp_elapsed:?}"
        );
    }

    #[tokio::test]
    async fn ensure_cloud_upload_dirs_runs_same_depth_concurrently() {
        let in_flight = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let max_in_flight = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let dirs: Vec<Vec<String>> = (0..6).map(|i| vec![format!("folder-{i}")]).collect();
        let res = ensure_cloud_upload_dirs(
            "root-0",
            &dirs,
            || Ok(()),
            |method, params| {
                let in_flight = in_flight.clone();
                let max_in_flight = max_in_flight.clone();
                async move {
                    match method {
                        "fs.list" => Ok(json!({"list": [], "total": 0, "hasMore": false})),
                        "fs.mkdir" => {
                            let name = params["name"].as_str().unwrap();
                            let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                            max_in_flight.fetch_max(cur, Ordering::SeqCst);
                            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                            in_flight.fetch_sub(1, Ordering::SeqCst);
                            Ok(json!({"done": true, "fid": format!("fid-{name}")}))
                        }
                        _ => unreachable!(),
                    }
                }
            },
            |_, _| {},
            |_| async { Ok(()) },
        )
        .await
        .unwrap();
        assert_eq!(res.created_dirs, 6);
        assert!(
            max_in_flight.load(Ordering::SeqCst) >= 2,
            "same-depth mkdir calls must execute concurrently"
        );
    }

    #[tokio::test]
    async fn ensure_cloud_upload_dirs_streams_depth_callbacks_before_deeper_levels() {
        let dirs = vec![
            vec!["A".to_string()],
            vec!["A".to_string(), "Sub".to_string()],
        ];
        let events_list: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let ec = events_list.clone();
        ensure_cloud_upload_dirs(
            "root-0",
            &dirs,
            || Ok(()),
            |method, params| {
                let ec = ec.clone();
                async move {
                    match method {
                        "fs.list" => Ok(json!({"list": [], "total": 0, "hasMore": false})),
                        "fs.mkdir" => {
                            let name = params["name"].as_str().unwrap();
                            ec.lock().unwrap().push(format!("mkdir:{name}"));
                            Ok(json!({"done": true, "fid": format!("fid-{name}")}))
                        }
                        _ => unreachable!(),
                    }
                }
            },
            |_, _| {},
            |level| {
                let events_list = events_list.clone();
                async move {
                    let names: Vec<String> = level
                        .iter()
                        .map(|(seg, _, fresh)| format!("{}:{fresh}", seg.join("/")))
                        .collect();
                    events_list
                        .lock()
                        .unwrap()
                        .push(format!("resolved:{}", names.join(",")));
                    Ok(())
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(
            *events_list.lock().unwrap(),
            vec![
                "mkdir:A".to_string(),
                "resolved:A:true".to_string(),
                "mkdir:Sub".to_string(),
                "resolved:A/Sub:true".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn coalesced_flush_and_new_upload_telemetry_fields_work() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, id) = fixture(dir.path());
        manager
            .checkpoint(&id, json!({"size": 10, "modified": 1, "phase": "parts"}))
            .unwrap();
        let sidecar = manager.checkpoint_sidecar_path(&id).unwrap();
        assert!(sidecar.exists());
        let seq = manager
            .update_returning_seq(&id, |t| {
                t.kind = "upload".into();
                t.status = "done".into();
                t.checkpoint = compact_completed_checkpoint("upload", &t.checkpoint);
            })
            .unwrap();
        manager
            .inner
            .pending_sidecar_cleanups
            .lock()
            .unwrap()
            .push((seq, id.clone()));
        manager.flush_pending().await.unwrap();
        assert!(!sidecar.exists());
        let persisted: Vec<Task> =
            serde_json::from_slice(&std::fs::read(&manager.inner.path).unwrap()).unwrap();
        assert_eq!(persisted[0].status, "done");

        let tel = RunTelemetry::new(1, 4, false);
        tel.add_upload_checkpoint_time(std::time::Duration::from_millis(7));
        tel.set_upload_baseline_cache(2);
        tel.inc_upload_recovery_retries();
        let sample = tel.to_sample("upload", "done", None);
        assert_eq!(sample["uploadCheckpointMs"], 7);
        assert_eq!(sample["uploadBaselineCache"], 2);
        assert_eq!(sample["uploadRecoveryRetries"], 1);
    }

    #[test]
    fn small_upload_in_memory_checkpoint_and_concurrency_lane_work() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, id) = fixture(dir.path());
        manager
            .checkpoint_in_memory(
                &id,
                json!({"size": 2048, "modified": 123, "identity": "1:2", "phase": "parts"}),
            )
            .unwrap();
        let sidecar = manager.checkpoint_sidecar_path(&id).unwrap();
        assert!(!sidecar.exists(), "in-memory checkpoint must not write disk sidecar");
        let task = manager.task(&id).unwrap();
        assert_eq!(task.checkpoint["size"], 2048);
        assert_eq!(task.checkpoint["phase"], "parts");
        assert_eq!(small_upload_concurrency_limit(1), 1);
        assert_eq!(small_upload_concurrency_limit(2), 6);
        assert_eq!(small_upload_concurrency_limit(4), 12);
        assert_eq!(small_upload_concurrency_limit(6), 16);
    }

    #[tokio::test]
    async fn share_download_enqueues_context_and_public_task_redacts_secrets() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("profile")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
            .unwrap();
        let manager = TransferManager::open(core).unwrap();
        let dl_dir = temp.path().join("downloads");
        std::fs::create_dir_all(&dl_dir).unwrap();

        let ids_val = manager
            .call(
                "transfer.download",
                json!({
                    "fids": ["share-fid-1"],
                    "names": ["demo.pdf"],
                    "sizes": [2048],
                    "relDirs": [["Docs", "2026"]],
                    "localDir": dl_dir.to_string_lossy(),
                    "fidTokens": ["fid-tok-secret"],
                    "share": {
                        "pwdId": "sharePwd123",
                        "stoken": "secret-stoken",
                        "passcode": "abcd"
                    }
                }),
            )
            .await
            .unwrap();
        let id = ids_val[0].as_str().unwrap().to_owned();
        let internal = manager.task(&id).unwrap();
        assert_eq!(internal.size, 2048);
        let sc = internal.share_context.expect("share_context persisted internally");
        assert_eq!(sc.pwd_id, "sharePwd123");
        assert_eq!(sc.stoken, "secret-stoken");
        assert_eq!(sc.share_fid_token, "fid-tok-secret");
        assert_eq!(sc.passcode.as_deref(), Some("abcd"));

        let public_serialized = manager.snapshot().to_string();
        assert!(!public_serialized.contains("secret-stoken"));
        assert!(!public_serialized.contains("fid-tok-secret"));
        assert!(!public_serialized.contains("shareContext"));

        manager.call("transfer.cancel", json!({"id": id})).await.unwrap();
        assert!(manager.task(&id).unwrap().share_context.is_none());
    }

    #[tokio::test]
    async fn small_download_fast_lane_summary_and_batch_fid_lookup_work() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("profile")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
            .unwrap();
        let manager = TransferManager::open(core.clone()).unwrap();
        let account = core.account_key();
        let dl_dir = temp.path().join("downloads");
        std::fs::create_dir_all(&dl_dir).unwrap();

        assert_eq!(small_download_concurrency_limit(1), 1);
        assert_eq!(small_download_concurrency_limit(2), 6);
        assert_eq!(small_download_concurrency_limit(3), 8);
        assert_eq!(small_download_concurrency_limit(4), 8);

        let mk_dl = |id: &str, size: u64, size_known: bool, status: &str, speed: u64| Task {
            id: id.into(),
            kind: "download".into(),
            name: format!("{id}.bin"),
            size,
            size_known,
            transferred: 0,
            status: status.into(),
            attempts: 0,
            created_at: now(),
            updated_at: now(),
            local_path: None,
            local_dir: Some(dl_dir.to_string_lossy().into()),
            fid: Some(format!("fid-{id}")),
            pdir_fid: None,
            error: None,
            error_code: None,
            speed,
            eta: -1,
            checkpoint: json!({}),
            account_key: account.clone(),
            account_uid: None,
            rate_limit_bps: 0,
            share_context: None,
            share_pwd_id: None,
            was_share: false,
            self_delivery: None,
            channel: None,
            fallback_reason: None,
            sample: None,
            view_revision: 0,
            persistence_warning: false,
        };

        {
            let mut list = manager.inner.tasks.lock().unwrap();
            list.push(mk_dl("zero", 0, true, "pending", 0));
            list.push(mk_dl("small-1", 1024, true, "running", 512));
            list.push(mk_dl("small-2", 4096, true, "pending", 0));
            list.push(mk_dl("unknown", 0, false, "pending", 0));
            list.push(mk_dl("big", 5 * 1024 * 1024, true, "paused", 0));
        }

        let fids = manager.small_regular_download_fids("fid-small-1", 10);
        assert_eq!(fids, vec!["fid-small-2".to_string()]);

        let sync = manager.snapshot_since(None);
        assert_eq!(sync["summary"]["total"], 5);
        assert_eq!(sync["summary"]["active"], 4);
        assert_eq!(sync["summary"]["running"], 1);
        assert_eq!(sync["summary"]["pending"], 3);
        assert_eq!(sync["summary"]["paused"], 1);
        assert_eq!(sync["summary"]["downSpeed"], 512);
        assert_eq!(sync["summary"]["upSpeed"], 0);
    }

    #[test]
    fn run_telemetry_emits_dec13_fast_fields() {
        let tel = RunTelemetry::new(1, 2, false);
        tel.set_download_channel("fast");
        tel.set_delivery_dfi("479");
        tel.set_fallback_reason("cdn_412");
        tel.set_token_ms(42);
        tel.inc_http_412();
        tel.inc_http_412();
        tel.mark_fast_ramp_hit();
        tel.set_coupon_used(true, Some(1.97));
        let sample = tel.to_sample("download", "done", None);
        assert_eq!(sample["downloadChannel"], "fast");
        assert_eq!(sample["deliveryDfi"], "479");
        assert_eq!(sample["fallbackReason"], "cdn_412");
        assert_eq!(sample["tokenMs"], 42);
        assert_eq!(sample["http412Count"], 2);
        assert_eq!(sample["fastRampHit"], true);
        assert_eq!(sample["couponUsed"], true);
        assert_eq!(sample["couponRatio"], 1.97);
    }

    #[tokio::test]
    async fn storage_full_pauses_sibling_pending_downloads() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("profile")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
            .unwrap();
        let manager = TransferManager::open(core.clone()).unwrap();
        let account = core.account_key();
        let mk = |id: &str, kind: &str, status: &str| Task {
            id: id.into(),
            kind: kind.into(),
            name: format!("{id}.bin"),
            size: 1024,
            size_known: true,
            transferred: 0,
            status: status.into(),
            attempts: 0,
            created_at: now(),
            updated_at: now(),
            local_path: None,
            local_dir: Some(temp.path().to_string_lossy().into()),
            fid: Some(id.into()),
            pdir_fid: None,
            error: None,
            error_code: None,
            speed: 0,
            eta: -1,
            checkpoint: json!({}),
            account_key: account.clone(),
            account_uid: None,
            rate_limit_bps: 0,
            share_context: None,
            share_pwd_id: None,
            was_share: false,
            self_delivery: None,
            channel: None,
            fallback_reason: None,
            sample: None,
            view_revision: 0,
            persistence_warning: false,
        };
        {
            let mut list = manager.inner.tasks.lock().unwrap();
            list.push(mk("dl-1", "download", "pending"));
            list.push(mk("dl-2", "download", "pending"));
            list.push(mk("ul-1", "upload", "pending"));
            list.push(mk("ul-running", "upload", "running"));
            let mut foreign = mk("ul-foreign", "upload", "pending");
            foreign.account_key = Some("different".into());
            list.push(foreign);
        }
        assert_eq!(manager.pause_pending_for_capacity("download", account.as_deref()), 2);
        assert_eq!(manager.task("dl-1").unwrap().status, "paused");
        assert_eq!(manager.task("dl-2").unwrap().status, "paused");
        assert_eq!(manager.task("ul-1").unwrap().status, "pending");
        assert_eq!(manager.pause_pending_for_capacity("upload", account.as_deref()), 1);
        assert_eq!(manager.task("ul-1").unwrap().status, "paused");
        assert_eq!(manager.task("ul-running").unwrap().status, "running");
        assert_eq!(manager.task("ul-foreign").unwrap().status, "pending");
    }

    #[tokio::test]
    async fn canceled_download_retry_resets_size_known_and_open_heals_legacy_zero_size() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("profile")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
            .unwrap();
        let manager = TransferManager::open(core.clone()).unwrap();
        let account = core.account_key();
        let target_file = temp.path().join("sample.bin");
        let part_file = temp.path().join("sample.bin.dl-cancel-retry.qkdownloading");
        let reserve_file = temp.path().join("sample.bin.qkreserve");
        std::fs::write(&part_file, b"partial-bytes").unwrap();
        std::fs::write(&reserve_file, b"dl-cancel-retry").unwrap();

        let dl_task = Task {
            id: "dl-cancel-retry".into(),
            kind: "download".into(),
            name: "sample.bin".into(),
            size: 8192,
            size_known: true,
            transferred: 512,
            status: "running".into(),
            attempts: 1,
            created_at: now(),
            updated_at: now(),
            local_path: Some(target_file.to_string_lossy().into()),
            local_dir: Some(temp.path().to_string_lossy().into()),
            fid: Some("fid-sample".into()),
            pdir_fid: None,
            error: None,
            error_code: None,
            speed: 100,
            eta: 80,
            checkpoint: json!({
                "total": 8192,
                "temp": part_file.to_string_lossy(),
                "target": target_file.to_string_lossy(),
            }),
            account_key: account.clone(),
            account_uid: None,
            rate_limit_bps: 0,
            share_context: None,
            share_pwd_id: None,
            was_share: false,
            self_delivery: None,
            channel: Some("standard".into()),
            fallback_reason: Some("cdn_412".into()),
            sample: None,
            view_revision: 0,
            persistence_warning: false,
        };
        let legacy_bad = Task {
            id: "dl-legacy-zero".into(),
            status: "paused".into(),
            size: 0,
            size_known: true,
            checkpoint: json!({}),
            self_delivery: None,
            channel: None,
            fallback_reason: None,
            ..dl_task.clone()
        };
        {
            let mut list = manager.inner.tasks.lock().unwrap();
            list.push(dl_task);
            list.push(legacy_bad);
        }
        manager.persist().unwrap();

        // D01 open healing check: re-open resets `size_known = false` on non-done 0-size downloads.
        let reopened = TransferManager::open(core.clone()).unwrap();
        assert!(!reopened.task("dl-legacy-zero").unwrap().size_known);

        // D02 + B07 + D01: stop_task(cancel=true) removes checkpoint & channel on retry without keeping stale size_known.
        reopened.call("transfer.cancel", json!({ "id": "dl-cancel-retry" })).await.unwrap();
        let canceled = reopened.task("dl-cancel-retry").unwrap();
        assert_eq!(canceled.status, "canceled");
        assert_eq!(canceled.checkpoint, json!({}));
        if cfg!(feature = "proprietary-engine") {
            assert!(!part_file.exists(), "canceled temp file must be removed (D02)");
            assert!(!reserve_file.exists(), "canceled reserve lock must be removed (D02)");
        }

        reopened.call("transfer.retry", json!({ "id": "dl-cancel-retry" })).await.unwrap();
        let retried = reopened.task("dl-cancel-retry").unwrap();
        assert_eq!(retried.status, "pending");
        assert_eq!(retried.size, 0);
        assert!(!retried.size_known, "canceled download retry must reset size_known");
        assert_eq!(retried.channel, None);
        assert_eq!(retried.fallback_reason, None);
    }

    #[tokio::test]
    async fn public_task_emits_channel_share_and_account_match_flags_and_share_retry_blocks() {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("profile")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
            .unwrap();
        let manager = TransferManager::open(core.clone()).unwrap();
        let ids = manager
            .call(
                "transfer.download",
                json!({
                    "fids": ["fid-s1", "fid-z0"],
                    "names": ["share.bin", "unknown.bin"],
                    "sizes": [4096, 0],
                    "localDir": temp.path().to_string_lossy(),
                    "share": { "pwdId": "pwd123", "stoken": "secret-stoken", "passcode": "9999" },
                    "fidTokens": ["ftok1", "ftok2"]
                }),
            )
            .await
            .unwrap();
        let share_id = ids[0].as_str().unwrap().to_string();
        let zero_id = ids[1].as_str().unwrap().to_string();
        // D03: seeded 0 size must not set size_known = true.
        assert!(!manager.task(&zero_id).unwrap().size_known);
        assert_eq!(manager.task(&zero_id).unwrap().size, 0);

        // B07: channel and fallbackReason appear in snapshot / sync / task_status.
        manager.set_task_channel(&share_id, Some("standard"), Some("cdn_412"));
        let status = manager.task_status(&share_id).unwrap();
        assert_eq!(status["channel"], "standard");
        assert_eq!(status["fallbackReason"], "cdn_412");
        assert_eq!(status["accountMatch"], true);
        assert_eq!(status["isShare"], true);
        assert_eq!(status["canSaveShare"], true);
        assert!(status.get("shareContext").is_none());

        // S04: canceling share download wipes share_context and retry must fail with SHARE_EXPIRED (never mutate into My-Drive).
        manager.call("transfer.cancel", json!({ "id": share_id })).await.unwrap();
        let after_cancel = manager.task_status(&share_id).unwrap();
        assert_eq!(after_cancel["isShare"], true);
        assert_eq!(after_cancel["canSaveShare"], false);
        let retry_err = manager.call("transfer.retry", json!({ "id": share_id })).await.unwrap_err();
        assert_eq!(retry_err.code, "SHARE_EXPIRED");
    }

    #[tokio::test]
    async fn small_concurrency_limits_do_not_throttle_large_settings_and_duplicate_roots_conflict() {
        assert_eq!(small_upload_concurrency_limit(20), 20);
        assert_eq!(small_upload_concurrency_limit(usize::MAX), usize::MAX);
        assert_eq!(small_download_concurrency_limit(12), 12);
        assert_eq!(small_download_concurrency_limit(usize::MAX), usize::MAX);

        let temp = tempfile::tempdir().unwrap();
        let dir_a = temp.path().join("a").join("Docs");
        let dir_b = temp.path().join("b").join("Docs");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();
        std::fs::write(dir_a.join("one.txt"), b"1").unwrap();
        std::fs::write(dir_b.join("two.txt"), b"2").unwrap();

        let err = expand_upload_sources(&[
            dir_a.to_string_lossy().into_owned(),
            dir_b.to_string_lossy().into_owned(),
        ])
        .unwrap_err();
        assert_eq!(err.code, "CONFLICT");

        // Same path twice deduplicates rather than conflicting.
        let ok = expand_upload_sources(&[
            dir_a.to_string_lossy().into_owned(),
            dir_a.to_string_lossy().into_owned(),
        ])
        .unwrap();
        assert_eq!(ok.files.len(), 1);
    }

    #[tokio::test]
    async fn fallback_cloud_dir_is_not_counted_as_fresh_and_partial_mkdir_preserves_resolved_siblings() {
        let dirs = vec![vec!["Existing".to_string()], vec!["Sibling".to_string()]];
        let flushed = Arc::new(Mutex::new(Vec::<String>::new()));
        let flushed_ref = flushed.clone();
        let list_calls = Arc::new(AtomicU32::new(0));
        let err = ensure_cloud_upload_dirs(
            "root-0",
            &dirs,
            || Ok(()),
            |method, params| {
                let list_calls = list_calls.clone();
                async move {
                    match method {
                        "fs.list" => {
                            if list_calls.fetch_add(1, Ordering::Relaxed) == 0 {
                                Ok(json!({ "list": [], "hasMore": false }))
                            } else {
                                Ok(json!({
                                    "list": [{ "fid": "fid-existing", "name": "Existing", "dir": true }],
                                    "hasMore": false
                                }))
                            }
                        }
                        "fs.mkdir" => {
                            let name = params["name"].as_str().unwrap();
                            if name == "Existing" {
                                Err(Error::new("CONFLICT", "目录已存在"))
                            } else {
                                Err(Error::new("SERVER", "transient"))
                            }
                        }
                        _ => unreachable!(),
                    }
                }
            },
            |_, _| {},
            |resolved| {
                let flushed_ref = flushed_ref.clone();
                async move {
                    for (_, fid, fresh) in resolved {
                        flushed_ref.lock().unwrap().push(format!("{fid}:{fresh}"));
                    }
                    Ok(())
                }
            },
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "SERVER");
        assert_eq!(*flushed.lock().unwrap(), vec!["fid-existing:false".to_string()]);
    }

    #[tokio::test]
    async fn pause_all_returning_ids_and_resume_ids_and_fast_ramp_gating_work() {
        let tel_std = RunTelemetry::new(1, 2, false);
        tel_std.set_download_channel("standard");
        tel_std.set_fast_ramp_hit(true);
        let sample_std = tel_std.to_sample("download", "done", None);
        assert!(sample_std["fastRampHit"].is_null());

        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("profile")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]))
            .unwrap();
        let manager = TransferManager::open(core.clone()).unwrap();
        let account = core.account_key();
        manager.inner.tasks.lock().unwrap().push(Task {
            id: "q06-1".into(),
            kind: "download".into(),
            name: "q06.bin".into(),
            size: 1024,
            size_known: true,
            transferred: 0,
            status: "pending".into(),
            attempts: 0,
            created_at: now(),
            updated_at: now(),
            local_path: None,
            local_dir: Some(temp.path().to_string_lossy().into()),
            fid: Some("fid-q06".into()),
            pdir_fid: None,
            error: None,
            error_code: None,
            speed: 0,
            eta: -1,
            checkpoint: json!({}),
            account_key: account,
            account_uid: None,
            rate_limit_bps: 0,
            share_context: None,
            share_pwd_id: None,
            was_share: false,
            self_delivery: None,
            channel: None,
            fallback_reason: None,
            sample: None,
            view_revision: 0,
            persistence_warning: false,
        });
        let paused = manager.pause_all_returning_ids().await.unwrap();
        assert_eq!(paused, vec!["q06-1".to_string()]);
        assert_eq!(manager.task("q06-1").unwrap().status, "paused");
        let resumed = manager.resume_ids(&paused).await.unwrap();
        assert_eq!(resumed, 1);
        assert_eq!(manager.task("q06-1").unwrap().status, "pending");
    }
}

#[cfg(test)]
#[test]
fn audit_bulk_preserves_concurrent_publication() {
    use std::sync::mpsc;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2).max_blocking_threads(1).enable_all().build().unwrap();
    rt.block_on(async {
        let temp = tempfile::tempdir().unwrap();
        let core = Core::open_no_proxy(temp.path().join("fixture")).unwrap();
        core.replace_cookies(json!([{"name":"fixture","value":"test","domain":"quark.cn"}])).unwrap();
        let manager = TransferManager::open(core).unwrap();
        // Exercise control operations without dispatching synthetic tasks to a worker.
        manager.inner.started.store(true, Ordering::SeqCst);
        let ids = manager.call("transfer.download",json!({"fids":["a","b"],"localDir":temp.path(),"sizes":[2048,1024]})).await.unwrap();
        let a=ids[0].as_str().unwrap();
        let b=ids[1].as_str().unwrap();
        manager.update_durable(a, |t| t.status = "paused".into()).unwrap();
        manager.update_durable(b, |t| t.status = "running".into()).unwrap();
        let (tx,rx) = mpsc::channel();
        let (entered,ready) = tokio::sync::oneshot::channel();
        let gate = tokio::task::spawn_blocking(move || {
            entered.send(()).unwrap();
            rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap();
        });
        ready.await.unwrap();
        // Poll the resume future right up to its queued blocking write.
        let mut action = Box::pin(manager.call("transfer.resumeAll",json!({})));
        std::future::poll_fn(|cx| {
            assert!(std::future::Future::poll(action.as_mut(),cx).is_pending());
            std::task::Poll::Ready(())
        }).await;
        manager.update_durable(b,|t|{t.status="done".into();t.transferred=1024;}).unwrap();
        tx.send(()).unwrap();
        gate.await.unwrap();
        assert_eq!(action.await.unwrap()["resumed"],1);
        manager.flush_pending().await.unwrap();
        assert_eq!(manager.task(b).unwrap().status,"done");
        let disk: Vec<Task>=serde_json::from_slice(&std::fs::read(&manager.inner.path).unwrap()).unwrap();
        assert_eq!(disk.iter().find(|t|t.id==b).unwrap().status,"done","other completed task on disk");
    });
}

#[tokio::test]
async fn bulk_write_failure_keeps_paused_and_failed_records() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open_no_proxy(dir.path().join("profile")).unwrap();
    core.replace_cookies(json!([{"name":"fixture","value":"test","domain":"quark.cn"}])).unwrap();
    let manager = TransferManager::open(core).unwrap();
    manager.inner.started.store(true, Ordering::SeqCst);
    let ids = manager.call("transfer.download", json!({
        "fids":["first", "second"], "localDir": dir.path(), "sizes":[42, 43]
    })).await.unwrap();
    let a = ids[0].as_str().unwrap();
    let b = ids[1].as_str().unwrap();
    manager.update_durable(a, |t| t.status = "paused".into()).unwrap();
    manager.update_durable(b, |t| {
        t.status = "error".into();
        t.error_code = Some("NETWORK".into());
    }).unwrap();
    let revision = manager.revision();
    let path = &manager.inner.path;
    let saved = path.with_extension("fixture");
    std::fs::rename(path, &saved).unwrap();
    std::fs::create_dir(path).unwrap();
    for method in ["transfer.resumeAll", "transfer.retryFailed"] {
        assert!(manager.call(method, json!({})).await.is_err());
        assert_eq!(manager.revision(), revision);
        assert_eq!(manager.task(a).unwrap().status, "paused");
        assert_eq!(manager.task(b).unwrap().status, "error");
        assert_eq!(manager.task(b).unwrap().error_code.as_deref(), Some("NETWORK"));
    }
    std::fs::remove_dir(path).unwrap();
    std::fs::rename(saved, path).unwrap();
    assert_eq!(manager.call("transfer.retryFailed", json!({})).await.unwrap()["retried"], 1);
    let records: Vec<Task> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(records.iter().find(|t| t.id == b).unwrap().status, "pending");
    assert_eq!(records.iter().find(|t| t.id == a).unwrap().status, "paused");
}

#[tokio::test]
async fn share_pwd_id_persists_across_reload_and_serializes_in_public_task() {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open_no_proxy(dir.path().join("profile")).unwrap();
    core.replace_cookies(json!([{"name":"fixture","value":"test","domain":"quark.cn"}])).unwrap();
    let manager = TransferManager::open(core.clone()).unwrap();
    manager.inner.started.store(true, Ordering::SeqCst);
    let ids = manager.call("transfer.download", json!({
        "fids": ["share-fid-1"],
        "localDir": dir.path(),
        "share": { "pwdId": "abc123XYZ", "stoken": "tok-1" },
        "fidTokens": ["ftok-1"],
        "sizes": [4096]
    })).await.unwrap();
    let id = ids[0].as_str().unwrap();
    let snap = manager.snapshot();
    let row = snap.as_array().unwrap().iter().find(|t| t["id"] == id).unwrap();
    assert_eq!(row["isShare"], true);
    assert_eq!(row["canSaveShare"], true);
    assert_eq!(row["sharePwdId"], "abc123XYZ");
    // Simulate failed share task where share_context was later cleared on restart: sharePwdId remains for one-click re-import/save
    manager.update_durable(id, |t| {
        t.status = "error".into();
        t.error_code = Some("SHARE_FORBIDDEN".into());
        t.share_context = None;
    }).unwrap();
    let reopened = TransferManager::open(core).unwrap();
    let snap2 = reopened.snapshot();
    let row2 = snap2.as_array().unwrap().iter().find(|t| t["id"] == id).unwrap();
    assert_eq!(row2["sharePwdId"], "abc123XYZ");
    assert_eq!(row2["isShare"], true);
    assert_eq!(row2["canSaveShare"], false);
}
