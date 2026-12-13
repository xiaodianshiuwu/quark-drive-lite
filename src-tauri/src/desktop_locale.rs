use std::sync::OnceLock;

type Catalog = serde_json::Value;

fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("desktop_locale.json")).expect("valid desktop catalog")
    })
}

fn catalog_locale(preferred: impl IntoIterator<Item = impl AsRef<str>>) -> &'static str {
    let rows = catalog().as_object().expect("desktop language catalog");
    for locale in preferred {
        let tag = locale.as_ref().replace('_', "-").to_ascii_lowercase();
        let language = tag.split('-').next().unwrap_or("");
        let key = if language == "zh" {
            let traditional = tag
                .split('-')
                .any(|part| matches!(part, "hant" | "tw" | "hk" | "mo"));
            if traditional {
                "zh-hant"
            } else {
                "zh-hans"
            }
        } else {
            language
        };
        if let Some((key, _)) = rows.get_key_value(key) {
            return key;
        }
    }
    "en"
}

pub fn text(key: &str) -> &'static str {
    let catalog = catalog();
    let language = catalog_locale(sys_locale::get_locales());
    catalog[language][key]
        .as_str()
        .or_else(|| catalog["en"][key].as_str())
        .expect("known desktop message")
}

#[cfg(target_os = "macos")]
pub fn macos_text(table: &str, key: &str, fallback: &str) -> String {
    use objc2_foundation::{NSBundle, NSString};

    let fallback = NSString::from_str(fallback);
    NSBundle::bundleWithIdentifier(&NSString::from_str("com.apple.AppKit")).map_or_else(
        || fallback.to_string(),
        |bundle| {
            bundle
                .localizedStringForKey_value_table(
                    &NSString::from_str(key),
                    Some(&fallback),
                    Some(&NSString::from_str(table)),
                )
                .to_string()
        },
    )
}


pub fn pick_dirs_title(params: &serde_json::Value) -> &'static str {
    let key = if params["purpose"].as_str() == Some("upload") {
        "pick_upload_dirs"
    } else {
        "pick_dirs"
    };
    text(key)
}

pub fn directory_picker_title(params: &serde_json::Value) -> &'static str {
    let key = if params["purpose"].as_str() == Some("profile") {
        "pick_dirs"
    } else {
        "save_dir"
    };
    text(key)
}

pub fn confirmation(params: &serde_json::Value) -> (&str, &str, &str) {
    let keys = match params["operation"].as_str() {
        Some("agent_disable") => Some(("agent_disable_title", "agent_disable_body")),
        Some("agent_rotate") => Some(("agent_rotate_title", "agent_rotate_body")),
        Some("agent_allow_delete") => Some(("agent_allow_delete_title", "agent_allow_delete_body")),
        Some("chat_clear") => Some(("chat_clear_title", "chat_clear_body")),
        _ => None,
    };
    if let Some((title, body)) = keys {
        (text(title), text(body), "")
    } else {
        (
            params["title"].as_str().unwrap_or_else(|| text("confirm")),
            params["message"].as_str().unwrap_or(""),
            params["detail"].as_str().unwrap_or(""),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_language_order_and_chinese_scripts() {
        assert_eq!(catalog_locale(["fr-CA", "zh-CN"]), "fr");
        assert_eq!(catalog_locale(["sv-SE", "ja-JP", "en"]), "ja");
        assert_eq!(catalog_locale(["zh_HK"]), "zh-hant");
        assert_eq!(catalog_locale(["zh-Hans-SG"]), "zh-hans");
        assert_eq!(catalog_locale(["C.UTF-8"]), "en");
    }

    #[test]
    fn every_locale_has_all_desktop_messages() {
        let rows = catalog().as_object().unwrap();
        let english = rows["en"].as_object().unwrap();
        for row in rows.values() {
            let row = row.as_object().unwrap();
            assert_eq!(row.len(), english.len());
            assert!(english
                .keys()
                .all(|key| row[key].as_str().is_some_and(|value| !value.is_empty())));
        }
    }
}
