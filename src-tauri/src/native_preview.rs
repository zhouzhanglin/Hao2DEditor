use crate::{preview, resources, Result};
use std::{
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::AppHandle;

pub struct Session {
    child: Child,
    _directory: tempfile::TempDir,
}
pub type Shared = Arc<Mutex<Option<Session>>>;

fn runner(app: &AppHandle) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "hao_runner.exe"
    } else {
        "hao_runner"
    };
    if let Some(path) = std::env::var_os("HAO_RUNNER_PATH").map(PathBuf::from) {
        return path.is_file().then_some(path);
    }
    let mut candidates = vec![resources(app).join("native-runners").join(name)];
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    if let Some(parent) = manifest.parent().and_then(Path::parent) {
        for build in [
            "build-hao2d-preview",
            "build-hao2d-preview/Release",
            "build-win-x64",
            "build-win-x64/Release",
            "build",
            "build/Release",
            "build-astc",
            "build-mac-arm64",
            "build-mac-x64",
        ] {
            candidates.push(parent.join("HaoEngineCpp").join(build).join(name));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

pub fn stop(shared: &Shared) {
    if let Some(mut session) = shared.lock().unwrap().take() {
        let _ = session.child.kill();
        let _ = session.child.wait();
    }
}

pub async fn start(app: &AppHandle, shared: &Shared, pending: preview::Pending) -> Result<()> {
    let executable = runner(app)
        .ok_or("找不到 hao_runner。请编译 HaoEngineCpp，或用 HAO_RUNNER_PATH 指定运行器路径。")?;
    let dir = tempfile::tempdir()?;
    preview::write_native(pending, dir.path())?;
    let log = std::fs::File::create(dir.path().join("runner.log"))?;
    let mut child = Command::new(executable)
        .arg("--hao2d-preview")
        .arg(dir.path())
        .arg("--width")
        .arg("900")
        .arg("--height")
        .arg("700")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log))
        .spawn()?;
    for _ in 0..80 {
        if dir.path().join("ready").is_file() {
            break;
        }
        if let Some(status) = child.try_wait()? {
            let log = std::fs::read_to_string(dir.path().join("runner.log")).unwrap_or_default();
            return Err(format!("hao_runner 启动失败 ({status})：{log}").into());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !dir.path().join("ready").is_file() {
        let _ = child.kill();
        let _ = child.wait();
        return Err("hao_runner 未响应。请重新编译支持 --hao2d-preview 的 HaoEngineCpp。".into());
    }
    stop(shared);
    let pid = child.id();
    *shared.lock().unwrap() = Some(Session {
        child,
        _directory: dir,
    });
    let shared = shared.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(250));
        let mut guard = shared.lock().unwrap();
        let Some(session) = guard.as_mut() else { break };
        if session.child.id() != pid {
            break;
        }
        if matches!(session.child.try_wait(), Ok(Some(_)) | Err(_)) {
            guard.take();
            break;
        }
    });
    Ok(())
}
