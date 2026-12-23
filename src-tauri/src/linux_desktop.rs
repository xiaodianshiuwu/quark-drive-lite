use crate::{desktop_locale, shell_error};
use gtk::prelude::*;
use quark_core::{Error, Result};
use serde_json::{json, Value};
use std::path::Path;
use tauri::Manager;

pub async fn show_item(path: &Path) -> Result<()> {
    let uri = tauri::Url::from_file_path(path)
        .map_err(|_| Error::new("INVALID_ARG", "无法生成本地文件地址"))?;
    let call = async {
        let bus = zbus::Connection::session().await.map_err(shell_error)?;
        bus.call_method(
            Some("org.freedesktop.FileManager1"),
            "/org/freedesktop/FileManager1",
            Some("org.freedesktop.FileManager1"),
            "ShowItems",
            &(vec![uri.as_str()], ""),
        )
        .await
        .map_err(shell_error)?;
        Ok::<(), Error>(())
    };
    tokio::time::timeout(std::time::Duration::from_secs(3), call)
        .await
        .map_err(|_| Error::new("TIMEOUT", "文件管理器响应超时"))??;
    Ok(())
}

pub async fn dialog(app: &tauri::AppHandle, method: &str, params: Value) -> Result<Value> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| Error::new("SYSTEM", "主窗口已关闭"))?;
    let method = method.to_string();
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        gtk::glib::MainContext::default().spawn_local(async move {
            let result = match window.gtk_window() {
                Ok(parent) => show_dialog(&parent, &method, params).await,
                Err(error) => Err(shell_error(error)),
            };
            let _ = send.send(result);
        });
    })
    .map_err(shell_error)?;
    receive.await.map_err(shell_error)?
}

async fn show_dialog(
    parent: &gtk::ApplicationWindow,
    method: &str,
    params: Value,
) -> Result<Value> {
    if method == "dialog.confirm" {
        let (title, message, detail) = desktop_locale::confirmation(&params);
        let dialog = gtk::MessageDialog::new(
            Some(parent),
            gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
            gtk::MessageType::Question,
            gtk::ButtonsType::OkCancel,
            message,
        );
        dialog.set_title(title);
        dialog.set_secondary_text(Some(detail).filter(|text| !text.is_empty()));
        dialog.set_default_response(gtk::ResponseType::Cancel);
        let response = dialog.run_future().await;
        dialog.close();
        unsafe {
            dialog.destroy();
        }
        return Ok(json!(response == gtk::ResponseType::Ok));
    }

    let (title, action, multiple) = match method {
        "dialog.pickFiles" => (
            desktop_locale::text("pick_files"),
            gtk::FileChooserAction::Open,
            true,
        ),
        "dialog.pickDirs" => (
            desktop_locale::pick_dirs_title(&params),
            gtk::FileChooserAction::SelectFolder,
            true,
        ),
        "dialog.saveDir" => (
            desktop_locale::directory_picker_title(&params),
            gtk::FileChooserAction::SelectFolder,
            false,
        ),
        _ => return Err(Error::new("INVALID_ARG", "未知系统操作")),
    };
    let picker = gtk::FileChooserNative::new(Some(title), Some(parent), action, None, None);
    picker.set_modal(true);
    picker.set_select_multiple(multiple);
    if let Some(path) = params["defaultPath"].as_str().filter(|p| !p.is_empty()) {
        picker.set_current_folder(path);
    }
    let response = picker.run_future().await;
    let paths = if response == gtk::ResponseType::Accept {
        picker.filenames()
    } else {
        Vec::new()
    };
    picker.destroy();
    let paths = paths
        .into_iter()
        .map(|path| {
            path.into_os_string()
                .into_string()
                .map_err(|_| Error::new("INVALID_ARG", "当前文件路径无法以 UTF-8 表示"))
        })
        .collect::<Result<Vec<_>>>()?;
    if multiple {
        Ok(json!(paths))
    } else {
        Ok(json!(paths.first()))
    }
}

pub fn configure_rendering() {
    // GTK and WebKit read their rendering environment during initialization.
    for arg in std::env::args_os().skip(1) {
        if arg == "--linux-x11"
            && std::env::var_os("DISPLAY").is_some_and(|value| !value.is_empty())
        {
            std::env::set_var("GDK_BACKEND", "x11");
        } else if arg == "--linux-software-rendering" {
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
        }
    }
}

pub fn runtime_info() -> Value {
    let distro = std::fs::read_to_string("/etc/os-release")
        .or_else(|_| std::fs::read_to_string("/usr/lib/os-release"))
        .ok()
        .and_then(|info| {
            info.lines()
                .find_map(|line| line.strip_prefix("PRETTY_NAME="))
                .map(|name| name.trim_matches(['"', '\'']).to_string())
        });
    let display = gtk::gdk::Display::default().map(|display| match display.type_().name() {
        "GdkWaylandDisplay" => "Wayland",
        "GdkX11Display" => "X11",
        _ => "GTK",
    });
    json!({
        "distro": distro,
        "display": display,
        "softwareRendering": std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").as_deref() == Some(std::ffi::OsStr::new("1")),
    })
}
