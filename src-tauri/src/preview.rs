use crate::{files, json, Result};
use axum::{
    body::Body,
    extract::State,
    http::{header, StatusCode, Uri},
    response::Response,
    Router,
};
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
};
use tokio::net::TcpListener;

macro_rules! asset {
    ($file:literal) => {
        include_bytes!(concat!("../../src/main/preview/", $file))
    };
}
macro_rules! english {
    ($file:literal) => {
        include_bytes!(concat!("../preview-en/", $file))
    };
}

#[derive(Deserialize)]
struct PageMeta {
    name: String,
}

#[derive(Deserialize)]
struct Session {
    #[serde(default)]
    kind: String,
    title: String,
    #[serde(default)]
    locale: String,
    pages: Vec<PageMeta>,
    skeletons: Vec<Skeleton>,
}

#[derive(Deserialize)]
struct LegacyPage {
    name: String,
    bytes: Value,
}

#[derive(Deserialize)]
struct LegacySession {
    #[serde(default)]
    kind: String,
    title: String,
    #[serde(default)]
    locale: String,
    pages: Vec<LegacyPage>,
    skeletons: Vec<Skeleton>,
}

impl LegacySession {
    fn into_parts(self) -> Result<(Session, Vec<Vec<u8>>)> {
        let mut pages = Vec::with_capacity(self.pages.len());
        let mut bytes = Vec::with_capacity(self.pages.len());
        for page in self.pages {
            pages.push(PageMeta { name: page.name });
            bytes.push(files::decode(&page.bytes)?);
        }
        Ok((
            Session {
                kind: self.kind,
                title: self.title,
                locale: self.locale,
                pages,
                skeletons: self.skeletons,
            },
            bytes,
        ))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Skeleton {
    id: String,
    name: String,
    json: String,
    atlas: String,
    animations: Vec<String>,
    skins: Vec<String>,
    default_animation: String,
    default_skin: String,
    #[serde(default)]
    nested: Vec<Value>,
}

type Asset = (&'static str, bytes::Bytes);
type Resources = HashMap<String, Asset>;
type Active = Arc<RwLock<Arc<Resources>>>;

pub struct Server {
    port: u16,
    token: String,
    resources: Active,
    task: tauri::async_runtime::JoinHandle<()>,
    revision: u64,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
        *self.resources.write().unwrap() = Arc::default();
    }
}

/// 分步上传中的预览会话：元数据先到，图集页字节通过 raw IPC 逐页填入。
pub struct Pending {
    session: Session,
    pages: Vec<Option<Vec<u8>>>,
}

pub fn begin(session: Value) -> Result<(String, Pending)> {
    let session: Session = serde_json::from_value(session)?;
    if session.skeletons.is_empty() {
        return Err("没有可预览的骨架".into());
    }
    let pages = vec![None; session.pages.len()];
    let id = uuid::Uuid::new_v4().simple().to_string();
    Ok((id, Pending { session, pages }))
}

pub fn push_page(pending: &mut Pending, index: usize, bytes: &[u8]) -> Result<()> {
    let slot = pending.pages.get_mut(index).ok_or("预览页索引超出范围")?;
    *slot = Some(bytes.to_vec());
    Ok(())
}

async fn route(State(resources): State<Active>, uri: Uri) -> Response {
    let resources = resources.read().unwrap().clone();
    let path = percent_decode_str(uri.path()).decode_utf8_lossy();
    if let Some((mime, bytes)) = resources.get(path.as_ref()) {
        return Response::builder()
            .header(header::CONTENT_TYPE, *mime)
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(bytes.clone()))
            .unwrap();
    }
    if !path.ends_with('/') {
        let location = format!("{}/", uri.path());
        if resources.contains_key(&location) {
            return Response::builder()
                .status(StatusCode::FOUND)
                .header(header::LOCATION, location)
                .body(Body::empty())
                .unwrap();
        }
    }
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Body::empty())
        .unwrap()
}

fn assets(session: Session, page_bytes: Vec<Vec<u8>>, prefix: &str, rev: u64) -> Result<Resources> {
    const HTML: &str = "text/html; charset=utf-8";
    const JS: &str = "text/javascript; charset=utf-8";
    const JSON: &str = "application/json; charset=utf-8";
    const TEXT: &str = "text/plain; charset=utf-8";
    let Session {
        kind,
        title,
        locale,
        pages,
        skeletons,
    } = session;
    let mut out = HashMap::new();
    let mut insert = |name: &str, mime, bytes| {
        out.insert(format!("{prefix}{name}"), (mime, bytes));
    };
    let en = locale == "en";
    let (html, app): (&[u8], &[u8]) = match kind.as_str() {
        "hao2d" => {
            insert(
                "pixi.js",
                JS,
                bytes::Bytes::from_static(asset!("vendor/pixi.min.js")),
            );
            insert(
                "hao2d-runtime.js",
                JS,
                bytes::Bytes::from_static(asset!("hao2dRuntime.generated.js")),
            );
            (
                if en {
                    english!("page-hao2d.html")
                } else {
                    asset!("page-hao2d.html")
                },
                if en {
                    english!("hao2dApp.js")
                } else {
                    asset!("hao2dApp.js")
                },
            )
        }
        "threejs" => {
            insert(
                "threejs-runtime.js",
                JS,
                bytes::Bytes::from_static(asset!("threejsRuntime.generated.js")),
            );
            (
                if en {
                    english!("page-threejs.html")
                } else {
                    asset!("page-threejs.html")
                },
                if en {
                    english!("threejsApp.js")
                } else {
                    asset!("threejsApp.js")
                },
            )
        }
        "vat" => {
            insert(
                "threejs-runtime.js",
                JS,
                bytes::Bytes::from_static(asset!("threejsRuntime.generated.js")),
            );
            (
                if en {
                    english!("page-vat.html")
                } else {
                    asset!("page-vat.html")
                },
                if en {
                    english!("vatApp.js")
                } else {
                    asset!("vatApp.js")
                },
            )
        }
        _ => {
            insert(
                "spine-core.js",
                JS,
                bytes::Bytes::from_static(include_bytes!("../spine-core.min.js")),
            );
            (
                if en {
                    english!("page.html")
                } else {
                    asset!("page.html")
                },
                if en {
                    english!("app.js")
                } else {
                    asset!("app.js")
                },
            )
        }
    };
    insert("", HTML, bytes::Bytes::from_static(html));
    insert("index.html", HTML, bytes::Bytes::from_static(html));
    insert("app.js", JS, bytes::Bytes::from_static(app));
    let mut manifest = Vec::new();
    for skeleton in skeletons {
        let id = &skeleton.id;
        let skeleton_bytes = bytes::Bytes::from(skeleton.json);
        insert(&format!("s/{id}.json"), JSON, skeleton_bytes.clone());
        insert(&format!("s/{id}.ske"), JSON, skeleton_bytes);
        insert(
            &format!("s/{id}.atlas"),
            TEXT,
            bytes::Bytes::from(skeleton.atlas),
        );
        manifest.push(json!({
            "id": id,
            "name": skeleton.name,
            "animations": skeleton.animations,
            "skins": skeleton.skins,
            "defaultAnimation": skeleton.default_animation,
            "defaultSkin": skeleton.default_skin,
            "nested": skeleton.nested
        }));
    }
    let manifest = serde_json::to_vec(&json!({"title":title,"rev":rev,"skeletons":manifest}))?;
    insert("manifest.json", JSON, manifest.into());
    for (page, data) in pages.into_iter().zip(page_bytes.into_iter()) {
        let mime = match page.name.to_ascii_lowercase().rsplit('.').next() {
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("webp") => "image/webp",
            _ => "image/png",
        };
        insert(&format!("pages/{}", page.name), mime, data.into());
    }
    Ok(out)
}

async fn install(
    current: &mut Option<Server>,
    next: Resources,
    token: String,
    revision: u64,
) -> Result<u16> {
    let next = Arc::new(next);
    if let Some(server) = current {
        *server.resources.write().unwrap() = next;
        server.revision = revision;
        return Ok(server.port);
    }
    let listener = TcpListener::bind("0.0.0.0:0").await?;
    let port = listener.local_addr()?.port();
    let resources = Arc::new(RwLock::new(next));
    let router = Router::new().fallback(route).with_state(resources.clone());
    let task = tauri::async_runtime::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            eprintln!("预览服务：{error}");
        }
    });
    *current = Some(Server {
        port,
        token,
        resources,
        task,
        revision,
    });
    Ok(port)
}

fn info(port: u16, token: &str, prefix: &str) -> Value {
    let mut hosts: Vec<_> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|address| !address.is_loopback())
        .filter_map(|address| match address.ip() {
            std::net::IpAddr::V4(ip) => Some(ip),
            _ => None,
        })
        .collect();
    hosts.sort_by_key(|ip| (!ip.is_private(), *ip));
    hosts.dedup();
    let urls: Vec<_> = hosts
        .iter()
        .map(|host| format!("http://{host}:{port}{prefix}"))
        .collect();
    json!({"url":format!("http://127.0.0.1:{port}{prefix}"),"lanUrls":urls,"token":token})
}

pub async fn finish(current: &mut Option<Server>, pending: Pending) -> Result<Value> {
    let Pending { session, pages } = pending;
    let mut page_bytes = Vec::with_capacity(pages.len());
    for (index, page) in pages.into_iter().enumerate() {
        page_bytes.push(page.ok_or_else(|| format!("预览页 #{} 尚未上传", index))?);
    }
    let token = current.as_ref().map_or_else(
        || uuid::Uuid::new_v4().simple().to_string(),
        |server| server.token.clone(),
    );
    let revision = current.as_ref().map_or(1, |server| server.revision + 1);
    let prefix = format!("/p/{token}/");
    let next = {
        let build_prefix = prefix.clone();
        tauri::async_runtime::spawn_blocking(move || {
            assets(session, page_bytes, &build_prefix, revision)
        })
        .await??
    };
    let port = install(current, next, token.clone(), revision).await?;
    Ok(info(port, &token, &prefix))
}

/// 兼容旧版渲染层一次性传入 base64 页数据的通道。
pub async fn start(current: &mut Option<Server>, session: Value) -> Result<Value> {
    let legacy: LegacySession = serde_json::from_value(session)?;
    let (session, page_bytes) = legacy.into_parts()?;
    if session.skeletons.is_empty() {
        return Err("没有可预览的骨架".into());
    }
    let token = current.as_ref().map_or_else(
        || uuid::Uuid::new_v4().simple().to_string(),
        |server| server.token.clone(),
    );
    let revision = current.as_ref().map_or(1, |server| server.revision + 1);
    let prefix = format!("/p/{token}/");
    let next = {
        let build_prefix = prefix.clone();
        tauri::async_runtime::spawn_blocking(move || {
            assets(session, page_bytes, &build_prefix, revision)
        })
        .await??
    };
    let port = install(current, next, token.clone(), revision).await?;
    Ok(info(port, &token, &prefix))
}

/// Write a native preview bundle using generated filenames, preserving atlas page names in the manifest.
pub fn write_native(pending: Pending, root: &std::path::Path) -> Result<()> {
    std::fs::create_dir_all(root)?;
    let locale = pending.session.locale.clone();
    let is_vat = pending.session.kind == "vat";
    let mut pages = Vec::new();
    for (index, (meta, bytes)) in pending
        .session
        .pages
        .into_iter()
        .zip(pending.pages)
        .enumerate()
    {
        let bytes = bytes.ok_or("预览图集页尚未上传")?;
        let ext = std::path::Path::new(&meta.name)
            .extension()
            .and_then(|s| s.to_str())
            .filter(|s| matches!(*s, "png" | "jpg" | "jpeg" | "webp"))
            .unwrap_or("png");
        let safe_name = is_vat
            && !meta.name.is_empty()
            && !meta.name.contains('/')
            && !meta.name.contains('\\')
            && meta.name != "."
            && meta.name != "..";
        let file = if safe_name {
            meta.name.clone()
        } else {
            format!("page{index}.{ext}")
        };
        std::fs::write(root.join(&file), bytes)?;
        pages.push(serde_json::json!({"name": meta.name, "file": file}));
    }
    let mut skeletons = Vec::new();
    for (index, entry) in pending.session.skeletons.into_iter().enumerate() {
        if is_vat {
            let vat_file = format!("s{index}.vat.json");
            // hao_runner 加载 VAT 图集主纹理时默认 flipY = true（OpenGL 底朝上），
            // 而导出 vat.json 的 UV 为顶朝下口径，这里仅在写入临时预览文件时翻转 V 轴以对齐。
            let vat_text = match serde_json::from_str::<Value>(&entry.json) {
                Ok(mut parsed) => {
                    if let Some(uvs) = parsed
                        .get_mut("mesh")
                        .and_then(|m| m.get_mut("uvs"))
                        .and_then(|u| u.as_array_mut())
                    {
                        for pair in uvs.chunks_mut(2) {
                            if let Some(v) = pair.get(1).and_then(|n| n.as_f64()) {
                                pair[1] = json!(1.0 - v);
                            }
                        }
                    }
                    serde_json::to_string(&parsed)?
                }
                Err(_) => entry.json,
            };
            std::fs::write(root.join(&vat_file), vat_text)?;
            skeletons.push(serde_json::json!({
                "id": entry.id, "name": entry.name, "vatFile": vat_file,
                "animations": entry.animations, "skins": entry.skins,
                "defaultAnimation": entry.default_animation, "defaultSkin": entry.default_skin
            }));
        } else {
            let json_file = format!("s{index}.json");
            let atlas_file = format!("a{index}.json");
            std::fs::write(root.join(&json_file), entry.json)?;
            std::fs::write(root.join(&atlas_file), entry.atlas)?;
            skeletons.push(serde_json::json!({
                "id": entry.id, "name": entry.name, "jsonFile": json_file, "atlasFile": atlas_file,
                "animations": entry.animations, "skins": entry.skins,
                "defaultAnimation": entry.default_animation, "defaultSkin": entry.default_skin,
                "nested": entry.nested
            }));
        }
    }
    std::fs::write(
        root.join("preview.json"),
        serde_json::to_vec(&serde_json::json!({
            "version": 1, "locale": locale, "pages": pages, "skeletons": skeletons
        }))?,
    )?;
    Ok(())
}

#[cfg(test)]
mod native_tests {
    use super::*;

    #[test]
    fn native_bundle_preserves_names_and_nested_references() {
        let (id, mut pending) = begin(json!({
            "kind": "hao2d", "title": "test", "locale": "zh-CN",
            "pages": [{"name": "atlas/page.png"}],
            "skeletons": [{
                "id": "s0", "name": "hero", "json": "ske", "atlas": "atlas",
                "animations": ["idle"], "skins": [], "defaultAnimation": "idle",
                "defaultSkin": "", "nested": [{"armatureName": "child", "id": "s1"}]
            }]
        }))
        .unwrap();
        assert!(!id.is_empty());
        assert!(write_native(
            Pending {
                session: Session {
                    kind: String::new(),
                    title: String::new(),
                    locale: String::new(),
                    pages: vec![PageMeta {
                        name: "missing.png".into()
                    }],
                    skeletons: vec![],
                },
                pages: vec![None],
            },
            tempfile::tempdir().unwrap().path()
        )
        .is_err());
        push_page(&mut pending, 0, b"image").unwrap();
        let dir = tempfile::tempdir().unwrap();
        write_native(pending, dir.path()).unwrap();
        let manifest: Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("preview.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["locale"], "zh-CN");
        assert_eq!(manifest["pages"][0]["name"], "atlas/page.png");
        assert_eq!(manifest["skeletons"][0]["nested"][0]["id"], "s1");
        assert_eq!(
            std::fs::read(dir.path().join("page0.png")).unwrap(),
            b"image"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("s0.json")).unwrap(),
            "ske"
        );
    }
}
