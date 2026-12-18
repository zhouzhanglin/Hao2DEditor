use crate::{Result, Value};
use serde::Deserialize;
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Entry {
    label: String,
    submenu: Vec<Entry>,
    #[serde(rename = "type")]
    kind: String,
    role: String,
    command: String,
    accelerator: Option<String>,
    register_accelerator: bool,
}

impl Default for Entry {
    fn default() -> Self {
        Self {
            label: String::new(),
            submenu: Vec::new(),
            kind: String::new(),
            role: String::new(),
            command: String::new(),
            accelerator: None,
            register_accelerator: true,
        }
    }
}

pub fn set(app: &AppHandle, template: Value) -> Result<()> {
    let entries: Vec<Entry> = serde_json::from_value(template)?;
    let menu = Menu::new(app)?;
    for entry in entries {
        let submenu = Submenu::new(app, entry.label, true)?;
        for item in entry.submenu {
            let label = Some(item.label.as_str());
            let predefined = match (item.kind.as_str(), item.role.as_str()) {
                ("separator", _) => Some(PredefinedMenuItem::separator(app)?),
                (_, "about") => Some(PredefinedMenuItem::about(
                    app,
                    label,
                    Some(AboutMetadata {
                        name: Some("Hao2D Editor".into()),
                        version: Some(env!("CARGO_PKG_VERSION").into()),
                        ..Default::default()
                    }),
                )?),
                (_, "hide") => Some(PredefinedMenuItem::hide(app, label)?),
                (_, "hideOthers") => Some(PredefinedMenuItem::hide_others(app, label)?),
                (_, "quit") => Some(PredefinedMenuItem::quit(app, label)?),
                (_, "close") => Some(PredefinedMenuItem::close_window(app, label)?),
                (_, "cut") => Some(PredefinedMenuItem::cut(app, label)?),
                (_, "selectAll") => Some(PredefinedMenuItem::select_all(app, label)?),
                _ => None,
            };
            if let Some(predefined) = predefined {
                submenu.append(&predefined)?;
            } else {
                let id = if item.command.is_empty() {
                    format!("role:{}", item.role)
                } else {
                    item.command
                };
                let accelerator = item
                    .accelerator
                    .filter(|_| item.register_accelerator)
                    .map(|key| key.replace("+,", "+Comma"));
                let native = MenuItem::with_id(app, id, item.label, true, accelerator)?;
                submenu.append(&native)?;
            }
        }
        menu.append(&submenu)?;
    }
    app.set_menu(menu)?;
    Ok(())
}

pub fn command(app: &AppHandle, id: &str) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    match id {
        "role:reload" => {
            let _ = window.reload();
        }
        "role:toggleDevTools" =>
        {
            #[cfg(debug_assertions)]
            if window.is_devtools_open() {
                window.close_devtools()
            } else {
                window.open_devtools()
            }
        }
        "role:resetZoom" | "role:zoomIn" | "role:zoomOut" => {
            let state = app.state::<crate::Desktop>();
            let mut current = state.zoom.lock().unwrap();
            let old = current.unwrap_or(1.0);
            let next = match id {
                "role:zoomIn" => (old + 0.1_f64).min(3.0),
                "role:zoomOut" => (old - 0.1_f64).max(0.5),
                _ => 1.0,
            };
            if window.set_zoom(next).is_ok() {
                *current = Some(next);
            }
        }
        _ => {
            let _ = window.emit("hao-menu-command", id);
        }
    }
}
