//! Optional, read-only drive tools. Only allowlisted fields cross the IPC boundary.
use crate::{
    features::Feature,
    files::{file_item, number, text, truth},
    Core, Error, Result,
};
use reqwest::{Method, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

fn invalid() -> Error {
    Error::new("INVALID_ARG", "工具参数无效")
}
fn arg<'a>(p: &'a Value, k: &str, n: usize) -> Result<&'a str> {
    p[k].as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= n && !s.contains('\0'))
        .ok_or_else(invalid)
}
fn feature(action: &str) -> Result<Feature> {
    Ok(match action {
        "pins" | "pin" | "unpin" | "common" => Feature::Favorites,
        "layout" | "setLayout" | "clearLayout" => Feature::Layout,
        "progress" | "saveProgress" | "clearProgress" => Feature::Resume,
        "shares" => Feature::Shares,
        "recent" => Feature::Recent,
        "created" | "saved" => Feature::Saved,
        "expiry" => Feature::Expiry,
        "content" => Feature::Content,
        "scan" | "digest" => Feature::Duplicates,
        _ => return Err(invalid()),
    })
}
fn share_item(v: &Value) -> Value {
    let url = v["share_url"]
        .as_str()
        .and_then(|s| Url::parse(s).ok())
        .filter(|u| {
            u.scheme() == "https"
                && u.host_str() == Some("pan.quark.cn")
                && u.username().is_empty()
                && u.password().is_none()
                && u.port().is_none()
                && u.path().strip_prefix("/s/").is_some_and(|k| {
                    !k.is_empty()
                        && k.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                })
        })
        .map(|u| format!("https://pan.quark.cn{}", u.path()));
    json!({"name":text(&v["title"]),"url":url,"createdAt":number(&v["created_at"],0),"expires":number(&v["expired_at"],0),
        "status":number(&v["status"],-1),"visits":number(&v["visit_user_count"],0)})
}
fn normalize(action: &str, env: &Value, page: i64, size: i64) -> Result<Value> {
    let data = &env["data"];
    if action == "expiry" {
        let total = number(&data["total"], -1);
        if total < 0 {
            return Err(Error::new("SERVER", "未能确认即将过期的项目数"));
        }
        return Ok(json!({"total":total}));
    }
    let raw = data
        .as_array()
        .or_else(|| data["list"].as_array())
        .ok_or_else(|| Error::new("SERVER", "云端未返回可用列表"))?;
    let total = number(&env["metadata"]["_total"], -1);
    let mut more = if total >= 0 {
        page * size < total
    } else {
        raw.len() >= size as usize
    };
    let mut rows = vec![];
    let mut seen = HashSet::new();
    let mut cursor = Value::Null;
    if action == "recent" {
        let c = &data["next_query_cursor"];
        more = !truth(&data["last_page"])
            && !truth(&c["last_page"])
            && !raw.is_empty()
            && c.is_object();
        if more {
            cursor = json!({"max_tm":c["max_tm"],"log_page":c["log_page"],"group_ids":c["group_ids"],"last_page":false});
        }
    }
    if action == "created" {
        more = false;
    }
    for group in raw {
        if action == "shares" {
            rows.push(share_item(group));
            continue;
        }
        let files = group["files"]
            .as_array()
            .or_else(|| group["file_list"].as_array());
        let list = if !group["fid"].is_null() {
            std::slice::from_ref(group)
        } else {
            files
                .map(Vec::as_slice)
                .unwrap_or_else(|| std::slice::from_ref(group))
        };
        for v in list {
            let f = if v["file_info"].is_object() {
                &v["file_info"]
            } else {
                v
            };
            let mut row = file_item(f);
            let id = text(&row["fid"]);
            if id.is_empty() || !seen.insert(id) {
                continue;
            }
            if action == "common" {
                row["dir"] = json!(true);
            }
            if action == "recent" {
                row["eventAt"] = json!(number(&f["event_extra"]["event_tm"], 0));
            }
            rows.push(row);
        }
    }
    if !raw.is_empty() && rows.is_empty() {
        return Err(Error::new("SERVER", "此版本暂不支持云端返回的记录格式"));
    }
    Ok(json!({"list":rows,"hasMore":more,"total":total,"cursor":cursor}))
}

impl Core {
    pub(crate) async fn library(&self, p: Value) -> Result<Value> {
        let action = arg(&p, "action", 32)?;
        let f = feature(action)?;
        let gen = self.session_generation();
        self.run_feature(f,async{
            let binding=self.account_key().ok_or_else(||Error::new("NEED_LOGIN","请先登录夸克网盘"))?;
            self.ensure_session(gen)?;
            let page=number(&p["page"],1).clamp(1,10000);
            let size=40;
            let out=match action {
                "pins"|"pin"|"unpin"|"layout"|"setLayout"|"clearLayout"|"progress"|"saveProgress"|"clearProgress"=>{
                    return self.local_library(gen,&binding,f,action,&p);
                }
                "common"=>self.post_in_session(gen,"/1/clouddrive/folder/list",json!({"type":"drive_common","page":page,"size":size,"fetch_total":0,"sort":"updated_at:desc","fetch_pdir_name":0})).await?,
                "shares"=>self.get_in_session(gen,"/1/clouddrive/share/mypage/detail",&[
                    ("_page",page.to_string()),("_size",size.to_string()),("_order_field","created_at".into()),("_order_type","desc".into()),("_fetch_total","1".into()),("_fetch_notify_follow","1".into()),("_share_type","0,1".into()),("_filter","all".into())]).await?,
                "recent"=>{
                    let mut body=json!({"item_size":size,"fetch_content_tag":1,"read_changelog":0,"fetch_pdir_name":1,"scene":"home_sub_page","file_source":"ex_offline_video","ex_source":"SAVE_SHARE","merge_batch_name":"SERIES","merge_global_group_name":"SERIES_PLAY"});
                    if p["video"]==true{body["q_cat"]=json!("video");}
                    if let Some(c)=p["cursor"].as_object(){
                        if p["cursor"].to_string().len()>8192 || !c.keys().all(|k|matches!(k.as_str(),"max_tm"|"log_page"|"group_ids"|"last_page")){return Err(invalid());}
                        body["query_cursor"]=p["cursor"].clone();
                    }
                    self.request(gen,Method::POST,"/1/clouddrive/behavior/recent/list",&[("kkkk","1".into())],Some(body)).await?
                }
                "created"=>self.post_in_session(gen,"/1/clouddrive/file/list_recent_create_file",json!({"scene":"file_list"})).await?,
                "saved"=>self.request(gen,Method::POST,"/1/clouddrive/share/v2/saveas/list",&[("kkkk","1".into())],Some(json!({"page":page,"size":size,"label":"SAVE_AS_TOP_LAYER","source":"save_as,group_saveas","sort":"updated_at:desc","fetch_all_file":1,"fetch_risk_file_name":1,"last_view_file_size":1,"fetch_dir_file_num":"n"}))).await?,
                "expiry"=>self.get_in_session(gen,"/1/clouddrive/file/recycle/about_expire_info",&[]).await?,
                "content"=>self.get_in_session(gen,"/1/clouddrive/file/content_search",&[("q",arg(&p,"keyword",512)?.into()),("_page",page.to_string()),("_size",size.to_string()),("_fetch_total","1".into())]).await?,
                "scan"=>return self.file_page(gen,&json!({"pdirFid":arg(&p,"fid",256)?,"page":page,"size":200,"sort":"file_type:asc,size:desc"}),false).await,
                "digest"=>return self.small_digest(gen,arg(&p,"fid",256)?).await,
                _=>return Err(invalid())
            };
            self.ensure_session(gen)?;
            normalize(action,&out,page,size)
        }).await
    }
    fn local_library(
        &self,
        gen: u64,
        binding: &str,
        f: Feature,
        action: &str,
        p: &Value,
    ) -> Result<Value> {
        let (owner, scope) = {
            let s = self.lock_state();
            if s.session_generation != gen {
                return Err(Error::new("ABORTED", "登录已变化"));
            }
            let user = s.document["account"]["userId"]
                .as_str()
                .filter(|u| !u.is_empty())
                .unwrap_or(binding);
            (
                hex::encode(Sha256::digest(user.as_bytes())),
                hex::encode(Sha256::digest(format!("{binding}/{gen}"))),
            )
        };
        let key = f.key();
        let fid = if matches!(action, "pins" | "clearProgress") {
            ""
        } else {
            arg(p, "fid", 256)?
        };
        if matches!(action, "pins" | "layout" | "progress") {
            let s = self.lock_state();
            if s.session_generation != gen {
                return Err(Error::new("ABORTED", "登录已变化"));
            }
            let values = s.document["library"][&owner][key]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            if action == "pins" {
                return Ok(json!({"list":values,"scope":scope}));
            }
            let found = values.iter().find(|v| {
                v["fid"] == fid && (action != "progress" || v["version"] == p["version"])
            });
            return Ok(json!({"value":found,"scope":scope}));
        }
        if p["scope"] != scope {
            return Err(Error::new("ABORTED", "此操作属于上一次登录"));
        }
        let record = match action {
            "pin" => Some(json!({"fid":fid,"name":arg(p,"name",1024)?,"dir":true})),
            "setLayout" => {
                let sort = arg(p, "sortBy", 60)?;
                let (col, order) = sort
                    .strip_prefix("file_type:asc,")
                    .and_then(|s| s.split_once(':'))
                    .ok_or_else(invalid)?;
                if !matches!(col, "updated_at" | "file_name" | "size")
                    || !matches!(order, "asc" | "desc")
                    || !matches!(p["viewMode"].as_str(), Some("grid" | "list"))
                {
                    return Err(invalid());
                }
                Some(json!({"fid":fid,"sortBy":sort,"viewMode":p["viewMode"]}))
            }
            "saveProgress" => {
                let seconds = p["seconds"]
                    .as_f64()
                    .filter(|v| (0.0..=604800.0).contains(v))
                    .ok_or_else(invalid)?;
                (seconds>=1.).then(||json!({"fid":fid,"version":p["version"].as_str().unwrap_or("").chars().take(96).collect::<String>(),"seconds":seconds}))
            }
            _ => None,
        };
        let mut overflow = false;
        self.update_in_session_if_changed(gen, |doc| {
            if !f.enabled(&crate::session::settings(doc)) {
                return false;
            }
            let slot = &mut doc["library"][&owner][key];
            let mut list = slot.as_array().cloned().unwrap_or_default();
            if action == "clearProgress" {
                list.clear();
            } else {
                list.retain(|v| v["fid"] != fid);
            }
            if let Some(entry) = record {
                if action == "pin" && list.len() >= 100 {
                    overflow = true;
                    return false;
                }
                list.insert(0, entry);
                list.truncate(300);
            }
            if slot.as_array() == Some(&list) {
                return false;
            }
            *slot = Value::Array(list);
            true
        })?;
        if overflow {
            return Err(Error::new(
                "LIMIT",
                "本机最多固定 100 个文件夹，请先取消固定一项",
            ));
        }
        Ok(json!({"ok":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features;
    #[test]
    fn normalized_lists_strip_private_links_and_secret_fields() {
        let item = json!({"fid":"a","file_name":"readme","file_type":1,"file_local_path":"private","preview_url":"private"});
        for (action, data) in [
            (
                "recent",
                json!({"list":[{"files":[item,item]}],"last_page":false,"next_query_cursor":{"max_tm":42,"log_page":1,"group_ids":[]}}),
            ),
            ("saved", json!({"list":[{"file_info":item}]})),
            ("content", json!({"list":[item]})),
            ("common", json!([item])),
        ] {
            let out = normalize(action, &json!({"data":data}), 1, 40).unwrap();
            assert_eq!(out["list"].as_array().unwrap().len(), 1);
            assert_eq!(out["list"][0]["fid"], "a");
            assert!(!out.to_string().contains("private"));
            assert_eq!(out["hasMore"], action == "recent");
            if action == "recent" {
                assert_eq!(out["cursor"]["max_tm"], 42);
            }
        }
        let link = share_item(
            &json!({"title":"sample","stoken":"private","share_url":"https://pan.quark.cn/s/test?secret=private#private"}),
        );
        assert_eq!(link["url"], "https://pan.quark.cn/s/test");
        assert!(!link.to_string().contains("private"));
        for u in [
            "https://example.com/s/abcd",
            "https://user@pan.quark.cn/s/example",
            "http://pan.quark.cn/s/test",
            "https://pan.quark.cn/s/foo/bar",
        ] {
            assert!(share_item(&json!({"share_url":u}))["url"].is_null());
        }
        assert!(normalize("common", &json!({}), 1, 40).is_err());
        assert!(normalize("expiry", &json!({}), 1, 40).is_err());
    }

    #[tokio::test]
    async fn tools_default_closed_and_follow_parent_revocation() {
        let d = tempfile::tempdir().unwrap();
        let core = Core::open(d.path()).unwrap();
        assert_eq!(Feature::ALL.len(), 24);
        for action in [
            "pins", "common", "shares", "recent", "saved", "created", "content", "expiry",
            "layout", "scan", "digest", "progress",
        ] {
            assert_eq!(
                core.library(json!({"action":action}))
                    .await
                    .unwrap_err()
                    .code,
                "FEATURE_DISABLED"
            );
        }
        assert_eq!(
            core.library(json!({"action":"invalid"}))
                .await
                .unwrap_err()
                .code,
            "INVALID_ARG"
        );
        let active = core
            .apply_feature_settings(features::preset("advanced").unwrap())
            .await
            .unwrap();
        assert!(Feature::Playlist.enabled(&active));
        assert!(Feature::Gallery.enabled(&active));
        assert!(!Feature::Keepalive.enabled(&active));
        let off = core
            .apply_feature_settings(
                json!({"mediaPlayback":false,"imagePreview":false,"documentPreview":false}),
            )
            .await
            .unwrap();
        for f in [
            Feature::Resume,
            Feature::Playlist,
            Feature::Subtitles,
            Feature::Gallery,
        ] {
            assert!(!f.enabled(&off));
        }
        for n in ["file.docx", "file.pdf", "file.vtt"] {
            assert_eq!(
                core.preview_open(json!({"fid":"a","name":n,"subtitle":true}))
                    .await
                    .unwrap_err()
                    .code,
                "FEATURE_DISABLED"
            );
        }
    }

    #[tokio::test]
    async fn local_records_are_versioned_scoped_and_durable() {
        let d = tempfile::tempdir().unwrap();
        let c = Core::open(d.path()).unwrap();
        c.set_settings(features::preset("advanced").unwrap())
            .unwrap();
        let cookies = json!([{"name":"fixture","value":"synthetic","domain":"quark.cn"}]);
        c.replace_cookies(cookies.clone()).unwrap();
        let scope = c.library(json!({"action":"pins"})).await.unwrap()["scope"].clone();
        let pin = json!({"action":"pin","fid":"1","name":"Private fixture","scope":scope});
        for _ in 0..2 {
            c.library(pin.clone()).await.unwrap();
        }
        c.library(json!({"action":"setLayout","fid":"1","sortBy":"file_type:asc,size:desc","viewMode":"grid","scope":scope})).await.unwrap();
        assert!(c.library(json!({"action":"setLayout","fid":"1","sortBy":"bad","viewMode":"grid","scope":scope})).await.is_err());
        c.library(
            json!({"action":"saveProgress","fid":"x","version":"1","seconds":60,"scope":scope}),
        )
        .await
        .unwrap();
        drop(c);
        let c = Core::open(d.path()).unwrap();
        let saved = c.library(json!({"action":"pins"})).await.unwrap();
        assert_eq!(saved["list"].as_array().unwrap().len(), 1);
        assert_eq!(
            c.library(json!({"action":"layout","fid":"1"}))
                .await
                .unwrap()["value"]["viewMode"],
            "grid"
        );
        assert_eq!(
            c.library(json!({"action":"progress","fid":"x","version":"1"}))
                .await
                .unwrap()["value"]["seconds"],
            60.
        );
        assert!(c
            .library(json!({"action":"progress","fid":"x","version":"2"}))
            .await
            .unwrap()["value"]
            .is_null());
        c.library(json!({"action":"clearProgress","scope":saved["scope"]}))
            .await
            .unwrap();
        assert!(c
            .library(json!({"action":"progress","fid":"x","version":"1"}))
            .await
            .unwrap()["value"]
            .is_null());
        c.replace_cookies(cookies).unwrap();
        assert_eq!(c.library(pin).await.unwrap_err().code, "ABORTED");
        assert_eq!(
            c.library(json!({"action":"pins"})).await.unwrap()["list"],
            json!([])
        );
    }
}
