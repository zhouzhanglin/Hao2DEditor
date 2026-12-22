fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "desktop",
        "read_file",
        "copy_files",
        "begin_write_batch",
        "push_write_chunk",
        "finish_write_batch",
        "begin_preview",
        "push_preview_page",
        "finish_preview",
        "finish_native_preview",
        "cancel_preview",
        "push_frame",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("无法生成桌面命令配置");
}
