use crate::{files, json, resources, Result, Value};
use serde::Serialize;
use serde_json::Map;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

struct Client {
    id: &'static str,
    label: &'static str,
    path: PathBuf,
    auto: bool,
}

fn clients(home: &Path, skills: bool) -> Vec<Client> {
    let simple = |id, label, auto| Client {
        id,
        label,
        path: home.join(format!(".{id}")),
        auto,
    };
    if skills {
        return vec![
            simple("codebuddy", "CodeBuddy", true),
            simple("claude", "Claude Code", true),
            simple("codex", "Codex", false),
            simple("workbuddy", "WorkBuddy", false),
            simple("trae", "Trae", false),
        ];
    }
    let settings = if cfg!(target_os = "windows") {
        home.join("AppData/Roaming")
    } else if cfg!(target_os = "macos") {
        home.join("Library/Application Support")
    } else {
        home.join(".config")
    };
    vec![
        Client {
            id: "claude",
            label: "Claude Desktop",
            path: settings.join("Claude/claude_desktop_config.json"),
            auto: true,
        },
        Client {
            id: "cursor",
            label: "Cursor",
            path: home.join(".cursor/mcp.json"),
            auto: true,
        },
        Client {
            id: "vscode",
            label: "VSCode / Copilot",
            path: settings.join("Code/User/settings.json"),
            auto: true,
        },
        simple("codex", "Codex", false),
        simple("workbuddy", "WorkBuddy", false),
        simple("codebuddy", "CodeBuddy", false),
        simple("deepseek", "DeepSeek Harness", false),
        simple("trae", "Trae", false),
        simple("zcode", "ZCode", false),
    ]
}

pub fn install_mcp(app: &AppHandle, info: &Value) -> Result<Value> {
    fn write_config(client: &Client, url: &str) -> Result<()> {
        let mut config: Map<String, Value> = match fs::read(&client.path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == ErrorKind::NotFound => Map::new(),
            Err(error) => return Err(error.into()),
        };
        fn object<'a>(
            parent: &'a mut Map<String, Value>,
            key: &str,
        ) -> Result<&'a mut Map<String, Value>> {
            parent
                .entry(key)
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or_else(|| format!("配置字段 {key} 必须是对象").into())
        }
        let server = if client.id == "vscode" {
            object(object(&mut config, "mcp")?, "servers")?
                .insert("hao2d-editor".into(), json!({"type":"http","url":url}))
        } else {
            object(&mut config, "mcpServers")?.insert("hao2d-editor".into(), json!({"url":url}))
        };
        let _ = server;
        files::write(&client.path, &serde_json::to_vec_pretty(&config)?)
    }

    let url = info["mcpUrl"].as_str().unwrap_or_default();
    let mut items = Vec::new();
    for client in clients(&app.path().home_dir()?, false) {
        let Client {
            id,
            label,
            auto,
            path,
        } = &client;
        let item = if !auto {
            json!({"id":id,"label":label,"status":"manual","installed":path.exists()})
        } else {
            match write_config(&client, url) {
                Ok(()) => json!({"id":id,"label":label,"status":"written","path":path}),
                Err(error) => {
                    json!({"id":id,"label":label,"status":"error","error":error.to_string()})
                }
            }
        };
        items.push(item);
    }
    Ok(json!({"running":true,"mcpUrl":url,"items":items}))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Skill {
    name: String,
    dir_name: String,
    version: Option<String>,
    description: String,
    path: PathBuf,
    files: usize,
}

fn metadata(path: &Path) -> Result<std::collections::HashMap<String, String>> {
    let text = fs::read_to_string(path)?;
    let mut lines = text.lines();
    if lines.next() != Some("---") {
        return Ok(Default::default());
    }
    Ok(lines
        .take_while(|line| *line != "---")
        .filter_map(|line| {
            line.split_once(':').map(|(key, value)| {
                (
                    key.trim().to_owned(),
                    value.trim().trim_matches(['"', '\'']).to_owned(),
                )
            })
        })
        .collect())
}

fn count_files(root: &Path) -> Result<usize> {
    let mut count = 0;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_dir() {
            count += count_files(&entry.path())?;
        } else if kind.is_file() {
            count += 1;
        }
    }
    Ok(count)
}

fn list_skills(root: &Path) -> Result<Vec<Skill>> {
    let mut skills = Vec::new();
    if !root.is_dir() {
        return Ok(skills);
    }
    for item in fs::read_dir(root)? {
        let item = item?;
        let dir_name = item.file_name().to_string_lossy().into_owned();
        let path = item.path();
        let manifest = path.join("SKILL.md");
        if !item.file_type()?.is_dir() || dir_name.starts_with('.') || !manifest.is_file() {
            continue;
        }
        let mut meta = metadata(&manifest)?;
        skills.push(Skill {
            name: meta.remove("name").unwrap_or_else(|| dir_name.clone()),
            dir_name,
            version: meta.remove("version"),
            description: meta.remove("description").unwrap_or_default(),
            files: count_files(&path)?,
            path,
        });
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(skills)
}

fn copy_command(skill: &Skill, target: &Path) -> String {
    if cfg!(target_os = "windows") {
        return format!(
            "xcopy \"{}\" \"{}\" /E /I /Y",
            skill.path.display(),
            target.join(&skill.dir_name).display()
        );
    }
    let quoted = |path: &Path| format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"));
    format!(
        "mkdir -p {} && cp -R {} {}/",
        quoted(target),
        quoted(&skill.path),
        quoted(target)
    )
}

const COMMAND_API_DOC: &str = include_str!("../../docs/ai-command-api.md");
const PLAYBOOK_DOC: &str = include_str!("../../docs/ai-playbook.md");

fn sync_text(path: &Path, content: &str) -> Result<()> {
    if fs::read_to_string(path).ok().as_deref() == Some(content) {
        return Ok(());
    }
    files::write(path, content.as_bytes())
}

/// 同步 Hao2D Editor 全局共享的 AI 文档到 userData 下的 `ai/` 目录，
/// 并返回文档、随包 Skill 与命令服务发现文件（command-server.json）的绝对路径，
/// 供各工程根目录的 `AGENT.md` 引用。
pub fn shared_docs(app: &AppHandle) -> Result<Value> {
    let data_dir = app.path().app_data_dir()?;
    let docs_dir = data_dir.join("ai");
    let command_api_path = docs_dir.join("hao2d-ai-command-api.md");
    let playbook_path = docs_dir.join("hao2d-ai-playbook.md");
    sync_text(&command_api_path, COMMAND_API_DOC)?;
    sync_text(&playbook_path, PLAYBOOK_DOC)?;

    let server_info_path = data_dir.join("command-server.json");
    let skills_dir = resources(app).join("skills");
    let skills = list_skills(&skills_dir)?;
    let skill_path = skills
        .first()
        .map(|skill| skill.path.join("SKILL.md"))
        .unwrap_or_else(|| skills_dir.join("hao2d-skeletal-animation").join("SKILL.md"));

    Ok(json!({
        "docsDir": docs_dir,
        "commandApiPath": command_api_path,
        "playbookPath": playbook_path,
        "serverInfoPath": server_info_path,
        "skillsDir": skills_dir,
        "skillPath": skill_path
    }))
}

pub fn skills_info(app: &AppHandle) -> Result<Value> {
    let root = resources(app).join("skills");
    let skills = list_skills(&root)?;
    let targets: Vec<_> = clients(&app.path().home_dir()?, true).into_iter().map(|client| {
        let path = client.path.join("skills");
        let installed = skills.first().and_then(|skill| {
            metadata(&path.join(&skill.dir_name).join("SKILL.md")).ok()
        });
        let version = installed.as_ref().and_then(|data| data.get("version"));
        let bundled = skills.first().and_then(|skill| skill.version.as_ref());
        json!({"id":client.id,"label":client.label,"path":path,"detected":client.path.exists(),"auto":client.auto,
            "installed":installed.is_some(),"installedVersion":version,
            "outdated":installed.is_some() && bundled.is_some() && version != bundled})
    }).collect();
    let copy = skills
        .first()
        .map(|skill| copy_command(skill, Path::new("<目标 skills 目录>")))
        .unwrap_or_default();
    Ok(
        json!({"path":root,"exists":root.is_dir(),"skills":skills,"copyCommand":copy,"targets":targets}),
    )
}

fn copy_tree(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn install_skill(skill: &Skill, root: &Path) -> Result<()> {
    fs::create_dir_all(root)?;
    let staging = tempfile::tempdir_in(root)?;
    let next = staging.path().join("next");
    let previous = staging.path().join("previous");
    let target = root.join(&skill.dir_name);
    copy_tree(&skill.path, &next)?;
    let existing = target.symlink_metadata().is_ok();
    if existing {
        fs::rename(&target, &previous)?;
    }
    if let Err(error) = fs::rename(next, &target) {
        if existing {
            if fs::rename(&previous, &target).is_err() {
                let backup = staging.keep();
                return Err(format!(
                    "写入 Skill 失败：{error}，原文件保留在 {}",
                    backup.join("previous").display()
                )
                .into());
            }
        }
        return Err(error.into());
    }
    Ok(())
}

pub fn install_skills(app: &AppHandle, options: &Value) -> Result<Value> {
    let root = resources(app).join("skills");
    let skills = list_skills(&root)?;
    let wanted: Vec<_> = skills
        .iter()
        .filter(|skill| {
            options["name"]
                .as_str()
                .is_none_or(|name| name == skill.name || name == skill.dir_name)
        })
        .collect();
    let first = wanted.first().ok_or("没有可安装的 Skill")?;
    if !options["dir"].is_null() {
        let path = files::path(&options["dir"])?;
        let items: Vec<_> = wanted.into_iter().map(|skill| match install_skill(skill, path) {
            Ok(()) => json!({"id":"custom","label":path,"status":"written","path":path.join(&skill.dir_name)}),
            Err(error) => json!({"id":"custom","label":path,"status":"error","error":error.to_string()}),
        }).collect();
        return Ok(json!({"items":items}));
    }
    let mut items = Vec::new();
    for client in clients(&app.path().home_dir()?, true) {
        let path = client.path.join("skills");
        let detected = client.path.exists();
        let item = if !detected {
            json!({"id":client.id,"label":client.label,"status":"manual","detected":false})
        } else if !client.auto {
            json!({"id":client.id,"label":client.label,"status":"manual","detected":true,"path":path,"copyCommand":copy_command(first,&path)})
        } else {
            match wanted
                .iter()
                .try_for_each(|skill| install_skill(skill, &path))
            {
                Ok(()) => {
                    json!({"id":client.id,"label":client.label,"status":"written","detected":true,"path":path})
                }
                Err(error) => {
                    json!({"id":client.id,"label":client.label,"status":"error","detected":true,"error":error.to_string()})
                }
            }
        };
        items.push(item);
    }
    Ok(json!({"items":items}))
}
