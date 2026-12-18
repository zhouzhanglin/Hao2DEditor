use crate::{json, Result};
use serde::Deserialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
};
use tauri::AppHandle;
use tokio::{
    io::AsyncWriteExt,
    process::{Child, Command},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    output_path: PathBuf,
    width: u32,
    height: u32,
    fps: f64,
    crf: Option<u32>,
}

pub struct Export {
    process: Child,
    output: PathBuf,
    temporary: tempfile::TempPath,
    frame_size: usize,
}

fn ffmpeg(app: &AppHandle) -> PathBuf {
    if let Some(path) = std::env::var_os("HAO2D_FFMPEG")
        .map(PathBuf::from)
        .filter(|path| path.is_file())
    {
        return path;
    }
    let (platform, exe) = if cfg!(target_os = "macos") {
        ("mac", "ffmpeg")
    } else if cfg!(target_os = "windows") {
        ("win", "ffmpeg.exe")
    } else {
        ("linux", "ffmpeg")
    };
    let root = crate::resources(app).join("ffmpeg");
    [
        root.join(platform).join(exe),
        root.join(exe),
        Path::new("/opt/homebrew/bin").join(exe),
        Path::new("/usr/local/bin").join(exe),
    ]
    .into_iter()
    .find(|path| path.is_file())
    .unwrap_or_else(|| PathBuf::from(exe))
}

pub struct Started {
    pub id: String,
    pub info: Value,
    pub export: Export,
}

pub fn start(app: &AppHandle, options: Value) -> Result<Started> {
    let options: Options = serde_json::from_value(options)?;
    let output = options.output_path;
    if !output.is_absolute()
        || !output
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
    {
        return Err("输出路径必须是绝对路径且后缀为 .mp4".into());
    }
    let (width, height) = (options.width, options.height);
    if width == 0 || height == 0 || width % 2 != 0 || height % 2 != 0 {
        return Err("视频宽高必须是正偶数（H.264 要求）".into());
    }
    if !(options.fps > 0.0 && options.fps <= 240.0) {
        return Err("视频帧率超出范围".into());
    }
    let frame_size = (width as usize)
        .checked_mul(height as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or("视频尺寸过大")?;
    let parent = output.parent().ok_or("缺少输出目录")?;
    std::fs::create_dir_all(parent)?;
    let temporary = tempfile::Builder::new()
        .suffix(".mp4")
        .tempfile_in(parent)?
        .into_temp_path();
    let ffmpeg = ffmpeg(app);
    let process = Command::new(&ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
        ])
        .arg(format!("{width}x{height}"))
        .arg("-r")
        .arg(options.fps.to_string())
        .args([
            "-i", "-", "-an", "-c:v", "libx264", "-preset", "medium", "-crf",
        ])
        .arg(options.crf.unwrap_or(18).min(40).to_string())
        .args(["-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y"])
        .arg(&temporary)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("启动 ffmpeg 失败（{}）：{error}", ffmpeg.display()))?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let info = json!({"sessionId":id,"ffmpeg":ffmpeg});
    Ok(Started {
        id,
        info,
        export: Export {
            process,
            output,
            temporary,
            frame_size,
        },
    })
}

pub async fn frame(export: &mut Export, bytes: &[u8]) -> Result<Value> {
    if bytes.len() != export.frame_size {
        return Err(format!(
            "RGBA 帧应为 {} 字节，收到 {} 字节",
            export.frame_size,
            bytes.len()
        )
        .into());
    }
    export
        .process
        .stdin
        .as_mut()
        .ok_or("视频管道已关闭")?
        .write_all(bytes)
        .await?;
    Ok(Value::Null)
}

pub async fn finish(mut export: Export) -> Result<Value> {
    drop(export.process.stdin.take());
    let result = export.process.wait_with_output().await?;
    if !result.status.success() {
        return Err(format!(
            "ffmpeg 编码失败：{}",
            String::from_utf8_lossy(&result.stderr)
        )
        .into());
    }
    export.temporary.persist(&export.output)?;
    Ok(json!({"path":export.output}))
}

pub async fn cancel(mut export: Export) -> Result<Value> {
    if export.process.try_wait()?.is_none() {
        export.process.kill().await?;
    }
    Ok(Value::Null)
}
