#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai_clients;
mod commands;
mod files;
mod menu;
mod native_preview;
mod preview;
mod video;

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow};
use tokio::sync::Mutex as AsyncMutex;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

type VideoSession = Arc<AsyncMutex<Option<video::Export>>>;
type WriteSession = Arc<AsyncMutex<Option<files::WriteBatch>>>;

#[derive(Default)]
struct Desktop {
    recent: Mutex<()>,
    command_server: AsyncMutex<Option<commands::Server>>,
    zoom: Mutex<Option<f64>>,
    watcher: Mutex<Option<RecommendedWatcher>>,
    pending_open: Mutex<Option<Vec<PathBuf>>>,
    preview: AsyncMutex<Option<preview::Server>>,
    native_preview: native_preview::Shared,
    preview_pending: AsyncMutex<HashMap<String, preview::Pending>>,
    write_batches: AsyncMutex<HashMap<String, WriteSession>>,
    videos: AsyncMutex<HashMap<String, VideoSession>>,
}

fn resources(app: &AppHandle) -> PathBuf {
    let bundled = app
        .path()
        .resource_dir()
        .ok()
        .map(|path| path.join("resources"));
    bundled
        .filter(|path| path.is_dir())
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources"))
}

fn recent(app: &AppHandle, state: &Desktop, method: &str, args: &Value) -> Result<Value> {
    let _guard = state.recent.lock().unwrap();
    let path = app.path().app_data_dir()?.join("recent-projects.json");
    let mut next: Vec<PathBuf> = fs::read(&path)
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default();
    if method == "recentList" {
        next.truncate(12);
        return Ok(json!(next));
    }
    let target = files::path(&args[0])?;
    next.retain(|item| item != target);
    if method == "recentAdd" {
        next.insert(0, target.to_path_buf());
        next.truncate(12);
    }
    files::write(&path, &serde_json::to_vec_pretty(&next)?)?;
    Ok(Value::Null)
}

fn watch(app: AppHandle, state: &Desktop, path: &Value) -> Result<Value> {
    let mut active = state.watcher.lock().unwrap();
    *active = None;
    if !path.is_null() {
        let path = files::path(path)?.to_path_buf();
        let emitted = path.clone();
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                if event.is_ok_and(|event| !event.kind.is_access()) {
                    let _ = app.emit("hao-assets-changed", json!({"dir":emitted}));
                }
            })?;
        let root = path
            .parent()
            .filter(|parent| parent.is_dir())
            .unwrap_or(&path);
        watcher.watch(root, RecursiveMode::Recursive)?;
        *active = Some(watcher);
    }
    Ok(Value::Null)
}

async fn dispatch(window: WebviewWindow, method: &str, mut args: Value) -> Result<Value> {
    let app = window.app_handle().clone();
    let state = app.state::<Desktop>();
    match method {
        "aiMcpInfo" | "aiInstallMcp" => {
            let mut server = state.command_server.lock().await;
            if server.is_none() {
                *server = Some(commands::start(app.clone()).await?);
            }
            let info = server.as_ref().unwrap().info();
            drop(server);
            if method == "aiInstallMcp" {
                tauri::async_runtime::spawn_blocking(move || ai_clients::install_mcp(&app, &info))
                    .await?
            } else {
                Ok(info)
            }
        }
        "aiSkillsInfo" => ai_clients::skills_info(&app),
        "aiSharedDocs" => {
            tauri::async_runtime::spawn_blocking(move || ai_clients::shared_docs(&app)).await?
        }
        "aiInstallSkill" => {
            tauri::async_runtime::spawn_blocking(move || ai_clients::install_skills(&app, &args[0]))
                .await?
        }
        "sendCommandResult" => {
            app.state::<commands::Renderer>().complete(args[0].take())?;
            Ok(Value::Null)
        }
        "setMenu" => {
            menu::set(&app, args[0].take())?;
            Ok(Value::Null)
        }
        "openDialog" => files::dialog(&app, args[0].take(), false).await,
        "saveDialog" => files::dialog(&app, args[0].take(), true).await,
        "recentList" | "recentAdd" | "recentRemove" => recent(&app, &state, method, &args),
        "watchAssetsDir" => watch(app.clone(), &state, &args[0]),
        "startPreview" => preview::start(&mut *state.preview.lock().await, args[0].take()).await,
        "stopNativePreview" => {
            native_preview::stop(&state.native_preview);
            Ok(Value::Null)
        }
        "stopPreview" => {
            state.preview_pending.lock().await.clear();
            state.preview.lock().await.take();
            Ok(Value::Null)
        }
        "startVideoExport" => {
            let started = video::start(&app, args[0].take())?;
            state
                .videos
                .lock()
                .await
                .insert(started.id, Arc::new(AsyncMutex::new(Some(started.export))));
            Ok(started.info)
        }
        "finishVideoExport" | "cancelVideoExport" => {
            let session = args[0].as_str().unwrap_or_default();
            let entry = state.videos.lock().await.remove(session);
            let Some(entry) = entry else {
                return match method {
                    "finishVideoExport" => Err("视频导出会话不存在".into()),
                    _ => Ok(Value::Null),
                };
            };
            let export = entry.lock().await.take();
            match (method, export) {
                ("finishVideoExport", Some(export)) => video::finish(export).await,
                ("finishVideoExport", None) => Err("视频导出会话已结束".into()),
                (_, Some(export)) => video::cancel(export).await,
                (_, None) => Ok(Value::Null),
            }
        }
        "openExternal" => {
            let url = tauri::Url::parse(args[0].as_str().ok_or("缺少链接")?)?;
            if !matches!(url.scheme(), "https" | "http") {
                return Err("链接必须使用 HTTP 或 HTTPS".into());
            }
            open::that_detached(url.as_str())?;
            Ok(Value::Null)
        }
        "setTitle" => {
            window.set_title(args[0].as_str().unwrap_or("Hao2D Editor"))?;
            Ok(Value::Null)
        }
        "systemLocale" => Ok(json!(sys_locale::get_locale().unwrap_or_default())),
        "consumeOpenRequests" => {
            let mut pending = state.pending_open.lock().unwrap();
            Ok(json!(pending.take().unwrap_or_default()))
        }
        "openRuntimesDir" | "aiOpenSkillsDir" => {
            let dir = resources(&app).join(if method == "openRuntimesDir" {
                "runtimes"
            } else {
                "skills"
            });
            if !dir.is_dir() {
                return Err(format!("找不到资源目录：{}", dir.display()).into());
            }
            open::that_detached(&dir)?;
            Ok(json!({"path":dir}))
        }
        _ => {
            let method = method.to_owned();
            tauri::async_runtime::spawn_blocking(move || files::dispatch(&app, &method, &args))
                .await?
        }
    }
}

#[tauri::command]
async fn desktop(window: WebviewWindow, method: String, args: Value) -> Value {
    match dispatch(window, &method, args).await {
        Ok(data) => json!({"ok":true,"data":data}),
        Err(error) => json!({"ok":false,"error":error.to_string()}),
    }
}

#[tauri::command]
async fn read_file(path: String) -> std::result::Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = json!(path);
        let bytes = fs::read(files::path(&path)?)?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

struct RawFrame<'a> {
    session: String,
    bytes: &'a [u8],
}

impl<'a, R: tauri::Runtime> tauri::ipc::CommandArg<'a, R> for RawFrame<'a> {
    fn from_command(
        command: tauri::ipc::CommandItem<'a, R>,
    ) -> std::result::Result<Self, tauri::ipc::InvokeError> {
        let session = command
            .message
            .headers()
            .get("hao-session")
            .and_then(|value| value.to_str().ok())
            .ok_or("缺少视频导出会话 ID")?;
        let tauri::ipc::InvokeBody::Raw(bytes) = command.message.payload() else {
            return Err("视频帧必须是二进制数据".into());
        };
        Ok(Self {
            session: session.to_owned(),
            bytes: bytes.as_slice(),
        })
    }
}

#[tauri::command]
async fn push_frame(window: WebviewWindow, frame: RawFrame<'_>) -> std::result::Result<(), String> {
    let state = window.state::<Desktop>();
    let entry = {
        let sessions = state.videos.lock().await;
        sessions
            .get(&frame.session)
            .cloned()
            .ok_or("视频导出会话不存在")?
    };
    let mut guard = entry.lock().await;
    let export = guard.as_mut().ok_or("视频导出会话已结束")?;
    video::frame(export, frame.bytes)
        .await
        .map_err(|error| error.to_string())?;
    Ok(())
}

struct RawChunk<'a> {
    batch: String,
    index: usize,
    bytes: &'a [u8],
}

impl<'a, R: tauri::Runtime> tauri::ipc::CommandArg<'a, R> for RawChunk<'a> {
    fn from_command(
        command: tauri::ipc::CommandItem<'a, R>,
    ) -> std::result::Result<Self, tauri::ipc::InvokeError> {
        let headers = command.message.headers();
        let batch = headers
            .get("hao-batch")
            .and_then(|value| value.to_str().ok())
            .ok_or("缺少写入批次 ID")?;
        let index = headers
            .get("hao-index")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<usize>().ok())
            .ok_or("缺少写入索引")?;
        let tauri::ipc::InvokeBody::Raw(bytes) = command.message.payload() else {
            return Err("文件内容必须是二进制数据".into());
        };
        Ok(Self {
            batch: batch.to_owned(),
            index,
            bytes: bytes.as_slice(),
        })
    }
}

struct RawPreviewPage<'a> {
    session: String,
    page: usize,
    bytes: &'a [u8],
}

impl<'a, R: tauri::Runtime> tauri::ipc::CommandArg<'a, R> for RawPreviewPage<'a> {
    fn from_command(
        command: tauri::ipc::CommandItem<'a, R>,
    ) -> std::result::Result<Self, tauri::ipc::InvokeError> {
        let headers = command.message.headers();
        let session = headers
            .get("hao-preview")
            .and_then(|value| value.to_str().ok())
            .ok_or("缺少预览会话 ID")?;
        let page = headers
            .get("hao-page")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<usize>().ok())
            .ok_or("缺少预览页索引")?;
        let tauri::ipc::InvokeBody::Raw(bytes) = command.message.payload() else {
            return Err("预览页必须是二进制数据".into());
        };
        Ok(Self {
            session: session.to_owned(),
            page,
            bytes: bytes.as_slice(),
        })
    }
}

#[tauri::command]
async fn copy_files(
    window: WebviewWindow,
    files: Vec<files::CopyInput>,
) -> std::result::Result<Vec<files::CopyResult>, String> {
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let results = files::copy_files(&files);
        for result in &results {
            if result.status == "copied" {
                if let Ok(target) = files::validate_path(&result.to) {
                    if let Some(parent) = target.parent() {
                        let _ = files::allow_dir(&app, parent);
                    }
                }
            }
        }
        results
    })
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn begin_write_batch(
    window: WebviewWindow,
    manifest: Vec<files::ManifestItem>,
) -> std::result::Result<String, String> {
    let batch = files::WriteBatch::new(manifest).map_err(|error| error.to_string())?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    window
        .state::<Desktop>()
        .write_batches
        .lock()
        .await
        .insert(id.clone(), Arc::new(AsyncMutex::new(Some(batch))));
    Ok(id)
}

#[tauri::command]
async fn push_write_chunk(
    window: WebviewWindow,
    chunk: RawChunk<'_>,
) -> std::result::Result<(), String> {
    let state = window.state::<Desktop>();
    let batch = {
        let map = state.write_batches.lock().await;
        map.get(&chunk.batch).cloned().ok_or("写入批次不存在")?
    };
    let mut guard = batch.lock().await;
    let write_batch = guard.as_mut().ok_or("写入批次已结束")?;
    write_batch
        .push_raw(chunk.index, chunk.bytes)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn finish_write_batch(
    window: WebviewWindow,
    batch_id: String,
) -> std::result::Result<Vec<files::WriteResult>, String> {
    let state = window.state::<Desktop>();
    let batch = {
        let mut map = state.write_batches.lock().await;
        map.remove(&batch_id)
    }
    .ok_or("写入批次不存在")?;
    let write_batch = {
        let mut guard = batch.lock().await;
        guard.take().ok_or("写入批次已结束")?
    };
    tauri::async_runtime::spawn_blocking(move || write_batch.finish())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn begin_preview(
    window: WebviewWindow,
    session: Value,
) -> std::result::Result<String, String> {
    let (id, pending) = preview::begin(session).map_err(|error| error.to_string())?;
    window
        .state::<Desktop>()
        .preview_pending
        .lock()
        .await
        .insert(id.clone(), pending);
    Ok(id)
}

#[tauri::command]
async fn push_preview_page(
    window: WebviewWindow,
    page: RawPreviewPage<'_>,
) -> std::result::Result<(), String> {
    let state = window.state::<Desktop>();
    let mut pending = state.preview_pending.lock().await;
    let entry = pending.get_mut(&page.session).ok_or("预览会话不存在")?;
    preview::push_page(entry, page.page, page.bytes).map_err(|error| error.to_string())
}

#[tauri::command]
async fn finish_preview(
    window: WebviewWindow,
    session_id: String,
) -> std::result::Result<Value, String> {
    let state = window.state::<Desktop>();
    let pending = {
        let mut map = state.preview_pending.lock().await;
        map.remove(&session_id)
    }
    .ok_or("预览会话不存在")?;
    let mut server = state.preview.lock().await;
    preview::finish(&mut server, pending)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn finish_native_preview(
    window: WebviewWindow,
    session_id: String,
) -> std::result::Result<(), String> {
    let state = window.state::<Desktop>();
    let pending = state
        .preview_pending
        .lock()
        .await
        .remove(&session_id)
        .ok_or("预览会话不存在")?;
    native_preview::start(window.app_handle(), &state.native_preview, pending)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn cancel_preview(
    window: WebviewWindow,
    session_id: String,
) -> std::result::Result<(), String> {
    window
        .state::<Desktop>()
        .preview_pending
        .lock()
        .await
        .remove(&session_id);
    Ok(())
}

fn main() {
    let paths = std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .filter(|path| {
            path.is_file()
                && path.extension().is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("hao2dproj") || ext.eq_ignore_ascii_case("proj")
                })
        })
        .filter_map(|path| path.canonicalize().ok())
        .collect();
    let application = tauri::Builder::default()
        .manage(commands::Renderer::default())
        .manage(Desktop {
            pending_open: Mutex::new(Some(paths)),
            ..Desktop::default()
        })
        .invoke_handler(tauri::generate_handler![
            desktop,
            read_file,
            copy_files,
            begin_write_batch,
            push_write_chunk,
            finish_write_batch,
            begin_preview,
            push_preview_page,
            finish_preview,
            finish_native_preview,
            cancel_preview,
            push_frame
        ])
        .on_menu_event(|app, event| menu::command(app, event.id().as_ref()))
        .build(tauri::generate_context!())
        .expect("无法启动 Hao2D Editor");
    application.run(|app, event| {
        if let RunEvent::Exit = event {
            let state = app.state::<Desktop>();
            native_preview::stop(&state.native_preview);
            if let Ok(mut server) = state.command_server.try_lock() {
                server.take();
            };
        }
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
        if let RunEvent::Opened { urls } = event {
            let paths: Vec<_> = urls
                .iter()
                .filter_map(|url| url.to_file_path().ok())
                .collect();
            let state: State<'_, Desktop> = app.state();
            let mut pending = state.pending_open.lock().unwrap();
            if let Some(queue) = pending.as_mut() {
                queue.extend(paths);
            } else {
                for path in paths {
                    let _ = app.emit("hao-open-project", path);
                }
            }
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
        let _ = (app, event);
    });
}
