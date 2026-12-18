use crate::{json, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use tauri::{AppHandle, Manager};

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct DialogOptions {
    title: Option<String>,
    default_path: Option<PathBuf>,
    filters: Vec<Filter>,
    directory: bool,
    multi: bool,
}

#[derive(Deserialize)]
struct Filter {
    name: String,
    extensions: Vec<String>,
}

pub async fn dialog(app: &AppHandle, options: Value, save: bool) -> Result<Value> {
    let options: DialogOptions = if options.is_null() {
        DialogOptions::default()
    } else {
        serde_json::from_value(options)?
    };
    let mut dialog = rfd::AsyncFileDialog::new();
    if let Some(title) = options.title {
        dialog = dialog.set_title(title);
    }
    if let Some(path) = options.default_path.as_deref() {
        if path.is_dir() {
            dialog = dialog.set_directory(path);
        } else {
            if let Some(parent) = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
            {
                dialog = dialog.set_directory(parent);
            }
            if let Some(name) = path.file_name() {
                dialog = dialog.set_file_name(name.to_string_lossy());
            }
        }
    }
    if !options.directory {
        for filter in &options.filters {
            dialog = dialog.add_filter(&filter.name, &filter.extensions);
        }
    }
    if save {
        let Some(file) = dialog.save_file().await else {
            return Ok(Value::Null);
        };
        let mut path = file.path().to_path_buf();
        if path.extension().is_none() {
            if let Some(ext) = options.filters.first().and_then(|f| f.extensions.first()) {
                path.set_extension(ext);
            }
        }
        return Ok(json!(path));
    }
    let files = match (options.directory, options.multi) {
        (true, true) => dialog.pick_folders().await.unwrap_or_default(),
        (true, false) => dialog.pick_folder().await.into_iter().collect(),
        (false, true) => dialog.pick_files().await.unwrap_or_default(),
        (false, false) => dialog.pick_file().await.into_iter().collect(),
    };
    let paths: Vec<_> = files.iter().map(|file| file.path()).collect();
    for path in &paths {
        if path.is_dir() {
            allow_dir(app, path)?;
        } else if let Some(parent) = path.parent() {
            allow_dir(app, parent)?;
        }
    }
    Ok(json!(paths))
}

pub fn allow_dir(app: &AppHandle, dir: &Path) -> Result<()> {
    app.asset_protocol_scope().allow_directory(dir, true)?;
    Ok(())
}

pub fn path(value: &Value) -> Result<&Path> {
    let value = value.as_str().ok_or("路径必须是字符串")?;
    validate_path(value)
}

pub fn validate_path(value: &str) -> Result<&Path> {
    let path = Path::new(value);
    if !path.is_absolute() || value.contains('\0') {
        return Err(format!("路径必须是有效的绝对路径：{value}").into());
    }
    Ok(path)
}

pub fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("缺少输出目录")?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    if let Ok(metadata) = fs::metadata(path) {
        temp.as_file().set_permissions(metadata.permissions())?;
    }
    temp.persist(path)?;
    Ok(())
}

/// 复制单个文件：先写到目标目录的临时文件，再原子替换目标。
pub fn copy(from: &Path, to: &Path) -> Result<()> {
    if from == to {
        return Ok(());
    }
    let parent = to.parent().ok_or("缺少输出目录")?;
    fs::create_dir_all(parent)?;
    let mut source = fs::File::open(from)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    std::io::copy(&mut source, temp.as_file_mut())?;
    if let Ok(metadata) = fs::metadata(to) {
        temp.as_file().set_permissions(metadata.permissions())?;
    }
    temp.persist(to)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyInput {
    pub from: String,
    pub to: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyResult {
    pub from: String,
    pub to: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn copy_one(from: &str, to: &str) -> CopyResult {
    let fail = |status: &'static str, error: String| CopyResult {
        from: from.to_owned(),
        to: to.to_owned(),
        status,
        error: Some(error),
    };
    let source = match validate_path(from) {
        Ok(path) => path,
        Err(error) => return fail("failed", error.to_string()),
    };
    let target = match validate_path(to) {
        Ok(path) => path,
        Err(error) => return fail("failed", error.to_string()),
    };
    let source_len = fs::metadata(source).map_or(0, |metadata| metadata.len());
    if source_len == 0 {
        let target_len = fs::metadata(target).map_or(0, |metadata| metadata.len());
        if target_len > 0 {
            return CopyResult {
                from: from.to_owned(),
                to: to.to_owned(),
                status: "skipped",
                error: None,
            };
        }
        return fail("missing", "源文件不存在或为空".into());
    }
    match copy(source, target) {
        Ok(()) => CopyResult {
            from: from.to_owned(),
            to: to.to_owned(),
            status: "copied",
            error: None,
        },
        Err(error) => fail("failed", error.to_string()),
    }
}

pub fn copy_files(files: &[CopyInput]) -> Vec<CopyResult> {
    files
        .iter()
        .map(|file| copy_one(&file.from, &file.to))
        .collect()
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WriteKind {
    Text,
    Binary,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestItem {
    pub path: String,
    pub kind: WriteKind,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub empty: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub path: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

enum BatchContent {
    InlineText(String),
    Empty,
    Raw,
}

struct BatchItem {
    path: PathBuf,
    display: String,
    content: BatchContent,
    done: bool,
    outcome: Option<std::result::Result<(), String>>,
}

/// raw 写入批次：manifest 在 begin 时登记路径与类型，二进制/大文本内容随后通过
/// `push_write_chunk` 逐条写入，`finish` 汇总每个文件的结果。
pub struct WriteBatch {
    items: Vec<BatchItem>,
}

impl WriteBatch {
    pub fn new(manifest: Vec<ManifestItem>) -> Result<Self> {
        if manifest.is_empty() {
            return Err("没有需要写入的文件".into());
        }
        let mut items = Vec::with_capacity(manifest.len());
        for item in manifest {
            let path = validate_path(&item.path)?.to_path_buf();
            if item.kind == WriteKind::Binary && item.text.is_some() {
                return Err(format!("二进制文件不能携带文本内容：{}", item.path).into());
            }
            let content = if item.empty {
                BatchContent::Empty
            } else if let Some(text) = item.text {
                BatchContent::InlineText(text)
            } else {
                BatchContent::Raw
            };
            items.push(BatchItem {
                path,
                display: item.path,
                content,
                done: false,
                outcome: None,
            });
        }
        Ok(Self { items })
    }

    pub fn push_raw(&mut self, index: usize, bytes: &[u8]) -> Result<()> {
        let item = self.items.get_mut(index).ok_or("写入索引超出范围")?;
        if !matches!(item.content, BatchContent::Raw) {
            return Err("该条目不接受原始字节".into());
        }
        if item.done {
            return Err("该条目内容已写入".into());
        }
        item.done = true;
        item.outcome = Some(write(&item.path, bytes).map_err(|error| error.to_string()));
        Ok(())
    }

    pub fn finish(mut self) -> Vec<WriteResult> {
        let mut out = Vec::with_capacity(self.items.len());
        for item in &mut self.items {
            let outcome = if item.done {
                item.outcome.take()
            } else {
                match &item.content {
                    BatchContent::InlineText(text) => {
                        Some(write(&item.path, text.as_bytes()).map_err(|error| error.to_string()))
                    }
                    BatchContent::Empty => {
                        Some(write(&item.path, &[]).map_err(|error| error.to_string()))
                    }
                    BatchContent::Raw => {
                        out.push(WriteResult {
                            path: item.display.clone(),
                            ok: false,
                            error: Some("缺少文件内容".into()),
                        });
                        continue;
                    }
                }
            };
            let (ok, error) = match outcome {
                Some(Ok(())) => (true, None),
                Some(Err(error)) => (false, Some(error)),
                None => (false, Some("文件内容未写入".into())),
            };
            out.push(WriteResult {
                path: item.display.clone(),
                ok,
                error,
            });
        }
        out
    }
}

pub fn decode(value: &Value) -> Result<Vec<u8>> {
    Ok(STANDARD.decode(value.as_str().ok_or("缺少二进制内容")?)?)
}

fn list_dir(
    root: &Path,
    dir: &Path,
    recursive: bool,
    depth: usize,
    out: &mut Vec<Value>,
) -> Result<()> {
    if depth > 12 {
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let kind = entry.file_type()?;
        if !kind.is_dir() && !kind.is_file() {
            continue;
        }
        let full = entry.path();
        let (size, mtime) = if kind.is_file() {
            let metadata = entry.metadata().ok();
            let time = metadata
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok());
            (
                metadata.map_or(0, |m| m.len()),
                time.map_or(0.0, |t| t.as_secs_f64() * 1000.0),
            )
        } else {
            (0, 0.0)
        };
        let relative = full
            .strip_prefix(root)?
            .components()
            .map(|s| s.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/");
        out.push(json!({"path":full,"name":name.to_string_lossy(),"relativePath":relative,"isDirectory":kind.is_dir(),"size":size,"mtimeMs":mtime}));
        if recursive && kind.is_dir() {
            list_dir(root, &full, recursive, depth + 1, out)?;
        }
    }
    Ok(())
}

pub fn dispatch(app: &AppHandle, method: &str, args: &Value) -> Result<Value> {
    let first = &args[0];
    match method {
        "readText" => {
            let bytes = fs::read(path(first)?)?;
            let text = String::from_utf8_lossy(&bytes);
            Ok(json!(text.strip_prefix('\u{feff}').unwrap_or(&text)))
        }
        "writeText" | "writeBinary" => {
            let target = path(first)?;
            if method == "writeText" {
                write(target, args[1].as_str().ok_or("缺少文本内容")?.as_bytes())?;
            } else {
                write(target, &decode(&args[1])?)?;
            }
            allow_dir(app, target.parent().ok_or("缺少输出目录")?)?;
            Ok(Value::Null)
        }
        "writeBatch" => {
            let items = first
                .as_array()
                .filter(|items| !items.is_empty())
                .ok_or("没有需要写入的文件")?;
            for item in items {
                let target = path(&item["path"])?;
                if let Some(text) = item["text"].as_str() {
                    write(target, text.as_bytes())?;
                } else {
                    write(target, &decode(&item["bytes"])?)?;
                }
            }
            Ok(Value::Null)
        }
        "listDir" => {
            let root = path(first)?;
            let mut out = Vec::new();
            if root.is_dir() {
                list_dir(
                    root,
                    root,
                    args[1].as_bool().unwrap_or_default(),
                    0,
                    &mut out,
                )?;
            }
            Ok(json!(out))
        }
        "exists" => Ok(json!(path(first)?.exists())),
        "deleteFile" => match fs::remove_file(path(first)?) {
            Ok(()) => Ok(json!(true)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(json!(false)),
            Err(error) => Err(error.into()),
        },
        "imageInfo" => {
            let mut out = Vec::new();
            for file in first.as_array().ok_or("缺少图片路径")? {
                let path = path(file)?;
                let (width, height) = imagesize::size(path)
                    .map(|s| (s.width, s.height))
                    .unwrap_or_default();
                if let Some(parent) = path.parent() {
                    allow_dir(app, parent)?;
                }
                out.push(
                    json!({"path":path,"name":path.file_name().map(|name| name.to_string_lossy()).unwrap_or_default(),"width":width,"height":height}),
                );
            }
            Ok(json!(out))
        }
        "registerAssetRoot" => {
            allow_dir(app, path(first)?)?;
            Ok(Value::Null)
        }
        "revealInFolder" => {
            let target = path(first)?;
            #[cfg(target_os = "macos")]
            std::process::Command::new("open")
                .arg("-R")
                .arg(target)
                .spawn()?;
            #[cfg(target_os = "windows")]
            std::process::Command::new("explorer")
                .arg("/select,")
                .arg(target)
                .spawn()?;
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            open::that(target.parent().unwrap_or(target))?;
            Ok(Value::Null)
        }
        _ => Err(format!("未知桌面命令：{method}").into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn path_string(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn list_dir_serializes_names_as_renderer_strings() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("骨架资料.atlas.txt");
        fs::write(&path, b"atlas").unwrap();
        let mut entries = Vec::new();
        list_dir(root.path(), root.path(), false, 0, &mut entries).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["name"], "骨架资料.atlas.txt");
        assert_eq!(entries[0]["relativePath"], "骨架资料.atlas.txt");
        assert_eq!(entries[0]["path"].as_str(), path.to_str());
    }

    #[test]
    fn write_creates_parents_and_overwrites() {
        let dir = temp_dir();
        let target = dir.path().join("a/b/out.txt");
        write(&target, b"first").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"first");
        write(&target, b"second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second");
    }

    #[test]
    fn copy_creates_parents_and_overwrites() {
        let dir = temp_dir();
        let source = dir.path().join("source.bin");
        let target = dir.path().join("nested/out/target.bin");
        fs::write(&source, [1u8, 2, 3]).unwrap();
        copy(&source, &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), [1, 2, 3]);
        fs::write(&source, [9u8, 8]).unwrap();
        copy(&source, &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), [9, 8]);
    }

    #[test]
    fn copy_files_reports_statuses() {
        let dir = temp_dir();
        let source = dir.path().join("source.png");
        fs::write(&source, [4u8, 5, 6]).unwrap();
        let created = dir.path().join("images/hero.png");
        let results = copy_files(&[CopyInput {
            from: path_string(&source),
            to: path_string(&created),
        }]);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].status, "copied");
        assert_eq!(fs::read(&created).unwrap(), [4, 5, 6]);

        // 源文件缺失但目标已有副本：跳过
        let missing_source = dir.path().join("missing.png");
        let existing = dir.path().join("images/existing.png");
        fs::write(&existing, [7u8]).unwrap();
        let results = copy_files(&[CopyInput {
            from: path_string(&missing_source),
            to: path_string(&existing),
        }]);
        assert_eq!(results[0].status, "skipped");

        // 源文件与目标都缺失：missing
        let results = copy_files(&[CopyInput {
            from: path_string(&missing_source),
            to: path_string(&dir.path().join("images/none.png")),
        }]);
        assert_eq!(results[0].status, "missing");

        // 非法路径：failed，且不阻断同批其它文件
        let results = copy_files(&[
            CopyInput {
                from: "relative.png".into(),
                to: path_string(&created),
            },
            CopyInput {
                from: path_string(&source),
                to: path_string(&dir.path().join("images/second.png")),
            },
        ]);
        assert_eq!(results[0].status, "failed");
        assert!(results[0].error.is_some());
        assert_eq!(results[1].status, "copied");
    }

    #[test]
    fn write_batch_handles_inline_empty_and_raw() {
        let dir = temp_dir();
        let text_path = dir.path().join("nested/text.txt");
        let binary_path = dir.path().join("nested/data.bin");
        let empty_path = dir.path().join("nested/empty.bin");
        let mut batch = WriteBatch::new(vec![
            ManifestItem {
                path: path_string(&text_path),
                kind: WriteKind::Text,
                text: Some("hello".into()),
                empty: false,
            },
            ManifestItem {
                path: path_string(&binary_path),
                kind: WriteKind::Binary,
                text: None,
                empty: false,
            },
            ManifestItem {
                path: path_string(&empty_path),
                kind: WriteKind::Binary,
                text: None,
                empty: true,
            },
        ])
        .unwrap();
        batch.push_raw(1, &[1, 2, 3, 4]).unwrap();
        assert!(batch.push_raw(1, &[5]).is_err());
        assert!(batch.push_raw(0, &[5]).is_err());
        assert!(batch.push_raw(9, &[5]).is_err());
        let results = batch.finish();
        assert!(results.iter().all(|result| result.ok));
        assert_eq!(fs::read(&text_path).unwrap(), b"hello");
        assert_eq!(fs::read(&binary_path).unwrap(), [1, 2, 3, 4]);
        assert_eq!(fs::read(&empty_path).unwrap().len(), 0);
    }

    #[test]
    fn write_batch_reports_missing_and_failed_items() {
        let dir = temp_dir();
        let missing_raw = dir.path().join("missing.bin");
        let ok_path = dir.path().join("ok.txt");
        let failed_path = dir.path().join("blocked");
        fs::create_dir(&failed_path).unwrap();
        let batch = WriteBatch::new(vec![
            ManifestItem {
                path: path_string(&missing_raw),
                kind: WriteKind::Binary,
                text: None,
                empty: false,
            },
            ManifestItem {
                path: path_string(&ok_path),
                kind: WriteKind::Text,
                text: Some("ok".into()),
                empty: false,
            },
            ManifestItem {
                path: path_string(&failed_path),
                kind: WriteKind::Text,
                text: Some("nope".into()),
                empty: false,
            },
        ])
        .unwrap();
        let results = batch.finish();
        assert!(!results[0].ok);
        assert_eq!(results[0].error.as_deref(), Some("缺少文件内容"));
        assert!(results[1].ok);
        assert!(!results[2].ok);
        assert!(results[2].error.is_some());
        assert_eq!(fs::read(&ok_path).unwrap(), b"ok");
    }

    #[test]
    fn write_batch_rejects_invalid_manifest() {
        assert!(WriteBatch::new(Vec::new()).is_err());
        let invalid = WriteBatch::new(vec![ManifestItem {
            path: "relative.txt".into(),
            kind: WriteKind::Text,
            text: Some("x".into()),
            empty: false,
        }]);
        assert!(invalid.is_err());
        let binary_text = WriteBatch::new(vec![ManifestItem {
            path: "/tmp/hao2d-test-binary.bin".into(),
            kind: WriteKind::Binary,
            text: Some("x".into()),
            empty: false,
        }]);
        assert!(binary_text.is_err());
    }
}
