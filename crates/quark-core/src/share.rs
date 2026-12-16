use std::{collections::HashSet, time::Duration};

use serde_json::{json, Value};

use crate::{files, session, Core, Error, Result};

const MAX_SHARE_PARSE_BYTES: usize = 16 * 1024;
const PASSCODE_KEYWORDS: &[&str] = &["提取码", "访问码", "密码", "pwd", "码"];

fn is_pwd_id_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')
}

fn valid_pwd_id(id: &str) -> bool {
    (6..=64).contains(&id.len()) && id.bytes().all(is_pwd_id_char)
}

fn valid_passcode_char(b: u8) -> bool {
    b.is_ascii_alphanumeric()
}

fn normalize_passcode(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.len() > 32 || trimmed.chars().any(|c| c.is_control()) {
        return Err(Error::new("INVALID_ARG", "提取码格式无效"));
    }
    Ok(trimmed.to_owned())
}

fn trim_to_char_boundary(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn find_url_passcode(tail: &str) -> String {
    let query_area = tail
        .split(['\n', '\r', ' ', '\t', '"', '\'', ')', ']', '>', '，', '。', '！'])
        .next()
        .unwrap_or("");
    let lower = query_area.to_ascii_lowercase();
    for needle in ["?pwd=", "&pwd="] {
        let mut search_from = 0;
        while let Some(pos) = lower[search_from..].find(needle) {
            let abs = search_from + pos + needle.len();
            let rest = &query_area.as_bytes()[abs..];
            if rest.len() >= 4
                && rest[..4].iter().copied().all(valid_passcode_char)
                && !rest.get(4).copied().is_some_and(valid_passcode_char)
            {
                return String::from_utf8_lossy(&rest[..4]).into_owned();
            }
            search_from = abs;
        }
    }
    String::new()
}

fn find_keyword_passcode(text: &str) -> String {
    let bytes = text.as_bytes();
    for kw in PASSCODE_KEYWORDS {
        let mut offset = 0;
        while let Some(pos) = text[offset..].find(kw) {
            let after_kw = offset + pos + kw.len();
            let rest = text[after_kw..].trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '：' | '=' | '为' | '是' | '【' | '[' | '(' | '（')
            });
            let code_bytes = rest.as_bytes();
            if code_bytes.len() >= 4
                && code_bytes[..4].iter().copied().all(valid_passcode_char)
                && !code_bytes.get(4).copied().is_some_and(valid_passcode_char)
            {
                return String::from_utf8_lossy(&code_bytes[..4]).into_owned();
            }
            offset = after_kw;
        }
    }
    // Case-insensitive `pwd` fallback when keyword casing varies (`PWD:` / `Pwd=`)
    let lower = text.to_ascii_lowercase();
    let mut offset = 0;
    while let Some(pos) = lower[offset..].find("pwd") {
        let after_kw = offset + pos + 3;
        if after_kw <= bytes.len() && text.is_char_boundary(after_kw) {
            let rest = text[after_kw..].trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '：' | '=' | '为' | '是' | '【' | '[' | '(' | '（')
            });
            let code_bytes = rest.as_bytes();
            if code_bytes.len() >= 4
                && code_bytes[..4].iter().copied().all(valid_passcode_char)
                && !code_bytes.get(4).copied().is_some_and(valid_passcode_char)
            {
                return String::from_utf8_lossy(&code_bytes[..4]).into_owned();
            }
        }
        offset = after_kw;
    }
    String::new()
}

pub(crate) fn parse_share_text(raw: &str) -> Vec<Value> {
    let capped = trim_to_char_boundary(raw, MAX_SHARE_PARSE_BYTES);
    let lower = capped.to_ascii_lowercase();
    let marker = "pan.quark.cn/s/";
    let mut hits: Vec<(usize, usize, String, String)> = Vec::new();
    let mut cursor = 0;
    while let Some(rel) = lower[cursor..].find(marker) {
        let start = cursor + rel;
        let id_start = start + marker.len();
        let bytes = capped.as_bytes();
        let mut id_end = id_start;
        while id_end < bytes.len() && is_pwd_id_char(bytes[id_end]) {
            id_end += 1;
        }
        let pwd_id = &capped[id_start..id_end];
        if valid_pwd_id(pwd_id) {
            let tail = &capped[id_end..];
            let url_pwd = find_url_passcode(tail);
            hits.push((start, id_end, pwd_id.to_owned(), url_pwd));
        }
        cursor = if id_end > id_start {
            id_end
        } else {
            capped[id_start..]
                .chars()
                .next()
                .map_or(capped.len(), |c| id_start + c.len_utf8())
        };
    }

    let mut out: Vec<Value> = Vec::new();
    let mut index_by_id: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (idx, (start, id_end, pwd_id, url_pwd)) in hits.iter().enumerate() {
        let next_start = hits
            .get(idx + 1)
            .map(|h| h.0)
            .unwrap_or(capped.len());
        let after_slice = trim_to_char_boundary(&capped[*id_end..next_start], 160);
        let mut passcode = if !url_pwd.is_empty() {
            url_pwd.clone()
        } else {
            find_keyword_passcode(after_slice)
        };
        if passcode.is_empty() && hits.len() == 1 && *start > 0 {
            let before_start = start.saturating_sub(64);
            let mut safe_start = before_start;
            while safe_start < *start && !capped.is_char_boundary(safe_start) {
                safe_start += 1;
            }
            passcode = find_keyword_passcode(&capped[safe_start..*start]);
        }

        if let Some(&existing) = index_by_id.get(pwd_id) {
            if out[existing]["passcode"].as_str().unwrap_or("").is_empty() && !passcode.is_empty() {
                out[existing]["passcode"] = json!(passcode);
            }
            continue;
        }
        index_by_id.insert(pwd_id.clone(), out.len());
        out.push(json!({
            "pwdId": pwd_id,
            "passcode": passcode,
            "url": format!("https://pan.quark.cn/s/{pwd_id}")
        }));
    }
    out
}

impl Core {
    pub(crate) async fn share_call(&self, method: &str, params: Value) -> Result<Value> {
        let generation = self.request_generation(&params)?;
        match method {
            "share.parse" => {
                let text = params["text"]
                    .as_str()
                    .or_else(|| params.as_str())
                    .unwrap_or("");
                Ok(json!({ "items": parse_share_text(text) }))
            }
            "share.token" => {
                let explicit_id = params["pwdId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let parsed = if explicit_id.is_none() {
                    let raw = params["text"]
                        .as_str()
                        .or_else(|| params["url"].as_str())
                        .unwrap_or("");
                    parse_share_text(raw).into_iter().next()
                } else {
                    None
                };
                let pwd_id = explicit_id
                    .or_else(|| {
                        parsed
                            .as_ref()
                            .and_then(|v| v["pwdId"].as_str())
                            .map(str::to_owned)
                    })
                    .filter(|id| valid_pwd_id(id))
                    .ok_or_else(|| Error::new("INVALID_ARG", "请输入有效的夸克分享链接（pan.quark.cn/s/...）"))?;
                let raw_passcode = params["passcode"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        parsed
                            .as_ref()
                            .and_then(|v| v["passcode"].as_str())
                            .filter(|s| !s.is_empty())
                    })
                    .unwrap_or("");
                let passcode = normalize_passcode(raw_passcode)?;
                let env = self
                    .post_in_session(
                        generation,
                        "/1/clouddrive/share/sharepage/token",
                        json!({
                            "pwd_id": pwd_id,
                            "passcode": passcode,
                            "support_visit_limit_private_share": true,
                        }),
                    )
                    .await?;
                let data = &env["data"];
                let stoken = files::required(&data["stoken"], "分享访问凭证 stoken")?;
                let author_obj = if data["author"].is_object() {
                    &data["author"]
                } else {
                    &data["share"]["author"]
                };
                let nickname = html_escape::decode_html_entities(&files::text(
                    author_obj
                        .get("nick_name")
                        .or_else(|| author_obj.get("nickname"))
                        .unwrap_or(&Value::Null),
                ))
                .into_owned();
                let avatar_raw = author_obj
                    .get("avatar_url")
                    .or_else(|| author_obj.get("avatar"))
                    .cloned()
                    .unwrap_or(Value::Null);
                let avatar = if let Some(inline) = session::inline_avatar(&avatar_raw) {
                    inline.to_owned()
                } else if let Some(url) = session::avatar_url(&avatar_raw) {
                    self.fetch_avatar(url, Duration::from_secs(3))
                        .await
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                let title = html_escape::decode_html_entities(&files::text(
                    data.get("title")
                        .or_else(|| data["share"].get("title"))
                        .unwrap_or(&Value::Null),
                ))
                .into_owned();
                let file_num = files::number(
                    data.get("file_num")
                        .or_else(|| data["share"].get("file_num"))
                        .unwrap_or(&Value::Null),
                    0,
                )
                .max(0);
                let expired_type = files::number(&data["expired_type"], 0);
                let expired_at = files::number(&data["expired_at"], 0);
                let is_owner = files::truth(&data["is_owner"]) || files::truth(&data["share"]["is_owner"]);
                Ok(json!({
                    "pwdId": pwd_id,
                    "url": format!("https://pan.quark.cn/s/{pwd_id}"),
                    "stoken": stoken,
                    "title": title,
                    "fileNum": file_num,
                    "expiredType": expired_type,
                    "expiredAt": expired_at,
                    "isOwner": is_owner,
                    "author": {
                        "nickname": nickname,
                        "avatar": avatar,
                    }
                }))
            }
            "share.detail" => {
                let pwd_id = files::required(&params["pwdId"], "分享 pwdId")?;
                if !valid_pwd_id(&pwd_id) {
                    return Err(Error::new("INVALID_ARG", "分享 pwdId 格式无效"));
                }
                let stoken = files::required(&params["stoken"], "分享访问凭证")?;
                let pdir_fid = params["pdirFid"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("0")
                    .to_owned();
                let page = files::number(&params["page"], 1).clamp(1, 100_000);
                let size = files::number(&params["size"], 100).clamp(1, 200);
                let sort = params["sort"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 64)
                    .unwrap_or("file_type:asc,updated_at:desc")
                    .to_owned();
                let fetch_share = params["fetchShare"]
                    .as_bool()
                    .unwrap_or(pdir_fid == "0" && page == 1);
                let env = self
                    .get_in_session(
                        generation,
                        "/1/clouddrive/share/sharepage/detail",
                        &[
                            ("pwd_id", pwd_id),
                            ("stoken", stoken),
                            ("pdir_fid", pdir_fid.clone()),
                            ("force", "0".into()),
                            ("_page", page.to_string()),
                            ("_size", size.to_string()),
                            ("_fetch_banner", "0".into()),
                            ("_fetch_share", if fetch_share { "1" } else { "0" }.into()),
                            ("_fetch_total", "1".into()),
                            ("_fetch_sub_dirs", "0".into()),
                            ("_sort", sort),
                            ("fetch_update_flag", "1".into()),
                            ("ver", "2".into()),
                        ],
                    )
                    .await?;
                let raw_list = files::list(&env).cloned().unwrap_or_default();
                let items: Vec<Value> = raw_list
                    .iter()
                    .map(|raw| {
                        let mut item = files::file_item(raw);
                        let token = files::text(
                            raw.get("share_fid_token")
                                .or_else(|| raw.get("shareFidToken"))
                                .unwrap_or(&Value::Null),
                        );
                        item["shareFidToken"] = json!(token);
                        item
                    })
                    .collect();
                let meta_total = files::number(
                    env["metadata"]
                        .get("_total")
                        .or_else(|| env["metadata"].get("total"))
                        .unwrap_or(&Value::Null),
                    -1,
                );
                let total = if meta_total >= 0 {
                    meta_total
                } else {
                    items.len() as i64
                };
                let count = files::number(&env["metadata"]["_count"], items.len() as i64);
                let has_more = if meta_total >= 0 {
                    page.saturating_sub(1)
                        .saturating_mul(size)
                        .saturating_add(count)
                        < meta_total
                        && !items.is_empty()
                } else {
                    items.len() as i64 >= size
                };
                let is_owner = files::number(&env["data"]["is_owner"], 0) == 1
                    || files::truth(&env["data"]["is_owner"]);
                let share_meta = &env["data"]["share"];
                let share = if share_meta.is_object() {
                    json!({
                        "title": html_escape::decode_html_entities(&files::text(&share_meta["title"])).into_owned(),
                        "fileNum": files::number(&share_meta["file_num"], total).max(0),
                        "isOwner": is_owner,
                        "authorNickname": html_escape::decode_html_entities(&files::text(
                            share_meta["author"]
                                .get("nick_name")
                                .or_else(|| share_meta["author"].get("nickname"))
                                .unwrap_or(&Value::Null),
                        )).into_owned(),
                    })
                } else {
                    Value::Null
                };
                Ok(json!({
                    "items": items,
                    "total": total,
                    "page": page,
                    "size": size,
                    "hasMore": has_more,
                    "pdirFid": pdir_fid,
                    "isOwner": is_owner,
                    "share": share,
                }))
            }
            "share.save" => {
                let pwd_id = files::required(&params["pwdId"], "分享 pwdId")?;
                if !valid_pwd_id(&pwd_id) {
                    return Err(Error::new("INVALID_ARG", "分享 pwdId 格式无效"));
                }
                let stoken = files::required(&params["stoken"], "分享访问凭证")?;
                let pdir_fid = params["pdirFid"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("0");
                let to_pdir_fid = params["toPdirFid"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("0");
                let save_all = files::truth(&params["saveAll"]);
                let body = if save_all {
                    let pdir_fid_token = params["pdirFidToken"]
                        .as_str()
                        .map(str::trim)
                        .unwrap_or("")
                        .to_owned();
                    let exclude_fids: Vec<String> = params["excludeFids"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| {
                            v.as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                        })
                        .collect();
                    json!({
                        "pwd_id": pwd_id,
                        "stoken": stoken,
                        "pdir_fid": pdir_fid,
                        "pdir_save_all": true,
                        "pdir_fid_token": pdir_fid_token,
                        "exclude_fids": exclude_fids,
                        "fid_list": [],
                        "fid_token_list": [],
                        "to_pdir_fid": to_pdir_fid,
                        "scene": "link",
                    })
                } else {
                    let fid_list = files::ids(&params["fidList"])?;
                    let fid_token_list: Vec<String> = params["fidTokenList"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|v| v.as_str().unwrap_or("").trim().to_owned())
                        .collect();
                    if fid_token_list.len() != fid_list.len()
                        || fid_token_list.iter().any(|t| t.is_empty())
                    {
                        return Err(Error::new("INVALID_ARG", "分享文件凭证不完整，请刷新列表后重试"));
                    }
                    let mut uniq = HashSet::with_capacity(fid_list.len());
                    for f in &fid_list {
                        if !uniq.insert(f.as_str()) {
                            return Err(Error::new("INVALID_ARG", "分享文件选择列表包含重复项"));
                        }
                    }
                    json!({
                        "pwd_id": pwd_id,
                        "stoken": stoken,
                        "fid_list": fid_list,
                        "fid_token_list": fid_token_list,
                        "pdir_fid": pdir_fid,
                        "to_pdir_fid": to_pdir_fid,
                        "scene": "link",
                    })
                };
                let env = self
                    .post_in_session(generation, "/1/clouddrive/share/sharepage/save", body)
                    .await?;
                let mut out = files::accepted_checked(&env)?;
                let gap = files::number(&env["metadata"]["tq_gap"], 500).clamp(200, 3000);
                out["tqGap"] = json!(gap);
                Ok(out)
            }
            _ => Err(Error::new("INVALID_ARG", "未知分享操作")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envelope_error;

    #[test]
    fn parse_share_text_extracts_url_and_passcodes() {
        let single = parse_share_text(
            "我用夸克网盘分享了「设计素材包」，点击链接即可保存：https://pan.quark.cn/s/ab12CD34ef56 提取码：k9M2",
        );
        assert_eq!(single.len(), 1);
        assert_eq!(single[0]["pwdId"], "ab12CD34ef56");
        assert_eq!(single[0]["passcode"], "k9M2");
        assert_eq!(single[0]["url"], "https://pan.quark.cn/s/ab12CD34ef56");

        let query_pwd = parse_share_text("pan.quark.cn/s/xy98ZW76ab12?pwd=Q1w2&entry=fun");
        assert_eq!(query_pwd.len(), 1);
        assert_eq!(query_pwd[0]["pwdId"], "xy98ZW76ab12");
        assert_eq!(query_pwd[0]["passcode"], "Q1w2");

        let multi = parse_share_text(
            "1) https://pan.quark.cn/s/first123456 访问码: a1b2\n2) https://pan.quark.cn/s/second654321?pwd=z9y8\n3) https://pan.quark.cn/s/first123456",
        );
        assert_eq!(multi.len(), 2);
        assert_eq!(multi[0]["pwdId"], "first123456");
        assert_eq!(multi[0]["passcode"], "a1b2");
        assert_eq!(multi[1]["pwdId"], "second654321");
        assert_eq!(multi[1]["passcode"], "z9y8");

        let no_pwd = parse_share_text("提取码：9988 无有效链接文本");
        assert!(no_pwd.is_empty());

        // NEW-01: Non-ASCII immediately following pan.quark.cn/s/ must never panic
        let utf8_edge = parse_share_text("https://pan.quark.cn/s/中文链接 与 pan.quark.cn/s/ab12CD34ef56 PWD【Q9z1】");
        assert_eq!(utf8_edge.len(), 1);
        assert_eq!(utf8_edge[0]["pwdId"], "ab12CD34ef56");
        assert_eq!(utf8_edge[0]["passcode"], "Q9z1");
    }

    #[test]
    fn share_error_codes_map_precisely() {
        for (biz, expected) in [
            (41006, "SHARE_NOT_FOUND"),
            (41007, "SHARE_BAD_PASSCODE"),
            (41008, "SHARE_NEED_PASSCODE"),
            (41010, "SHARE_ILLEGAL"),
            (41011, "SHARE_EXPIRED"),
            (41016, "SHARE_STOKEN_EXPIRED"),
            (41022, "SHARE_AUDITING"),
            (41060, "SHARE_DIRECT_FORBIDDEN"),
            (45058, "SHARE_READER_LIMIT"),
        ] {
            let err = envelope_error(200, &json!({ "status": 400, "code": biz, "message": "raw" }))
                .expect("mapped share error");
            assert_eq!(err.code, expected, "biz={biz}");
            assert_eq!(err.biz_code, Some(biz));
        }
    }
}
