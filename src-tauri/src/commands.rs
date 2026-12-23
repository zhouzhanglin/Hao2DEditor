use crate::{files, json, Result, Value};
use axum::{
    body::{to_bytes, Body},
    extract::{
        ws::{Message, WebSocket},
        Request, State, WebSocketUpgrade,
    },
    http::{header, HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::{
    net::TcpListener,
    sync::{oneshot, Mutex as AsyncMutex},
};

const NOTICE: &str = concat!(
    "与 Hao2DEditor 通信请勿经 shell 执行 curl 拼命令：已加载 MCP 时直接调用对应工具（tools/call）；",
    "否则请用你自己的 HTTP 请求能力（fetch / requests 等）访问本服务地址。curl 仅供人工调试。"
);
const PLAYBOOK: &str = include_str!("../../docs/ai-playbook.md");
const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub struct Renderer {
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    transaction: AsyncMutex<()>,
}

impl Renderer {
    async fn call(&self, app: &AppHandle, name: &str, args: &Value) -> Value {
        let Some(window) = app.get_webview_window("main") else {
            return failure("编辑器窗口没打开，命令没人执行");
        };
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (sender, response) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, sender);
        let result = if let Err(error) = window.emit(
            "hao-command-request",
            json!({"id":id,"name":name,"args":args}),
        ) {
            failure(error)
        } else {
            match tokio::time::timeout(Duration::from_secs(20), response).await {
                Ok(Ok(result)) => result,
                _ => failure("命令超时（20 秒没回结果）"),
            }
        };
        self.pending.lock().unwrap().remove(&id);
        result
    }

    pub fn complete(&self, response: Value) -> Result<()> {
        let id = response["id"].as_u64().ok_or("无效的命令 ID")?;
        if let Some(sender) = self.pending.lock().unwrap().remove(&id) {
            let _ = sender.send(response);
        }
        Ok(())
    }
}

#[derive(Clone)]
struct Access {
    app: AppHandle,
    token: String,
    url: String,
    port: u16,
}

impl Access {
    fn renderer(&self) -> tauri::State<'_, Renderer> {
        self.app.state::<Renderer>()
    }

    fn authorized(&self, uri: &Uri, headers: &HeaderMap) -> bool {
        let bearer = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "));
        let token_header = headers
            .get("x-hao2d-token")
            .and_then(|value| value.to_str().ok());
        let query = uri
            .query()
            .unwrap_or_default()
            .split('&')
            .filter_map(|entry| entry.strip_prefix("token="));
        bearer == Some(self.token.as_str())
            || token_header == Some(self.token.as_str())
            || query.into_iter().any(|token| token == self.token)
    }

    async fn call(&self, name: &str, args: &Value) -> Value {
        let renderer = self.renderer();
        let _lock = renderer.transaction.lock().await;
        renderer.call(&self.app, name, args).await
    }

    async fn batch(&self, commands: &Value, input: &Value) -> Result<Value> {
        let commands = commands
            .as_array()
            .filter(|items| !items.is_empty())
            .ok_or("commands 必须是非空数组")?;
        let commands: Vec<_> = commands
            .iter()
            .enumerate()
            .map(|(i, command)| {
                name(command)
                    .map(|name| (name, &command["args"]))
                    .ok_or_else(|| format!("commands[{i}] 缺少 name（命令名）"))
            })
            .collect::<std::result::Result<_, _>>()?;
        let label = input["label"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("AI 批量操作");
        let transaction = input["transaction"].as_bool().unwrap_or(false);
        let renderer = self.renderer();
        let _lock = renderer.transaction.lock().await;
        if transaction {
            let begin = renderer
                .call(&self.app, "beginTransaction", &json!({"label":label}))
                .await;
            if begin["ok"] != true {
                return Ok(begin);
            }
        }
        let mut results = Vec::new();
        let mut successful = true;
        for (name, args) in commands {
            let mut step = renderer.call(&self.app, name, args).await;
            successful = step["ok"] == true;
            step.as_object_mut().unwrap().remove("id");
            step["name"] = json!(name);
            results.push(step);
            if !successful {
                break;
            }
        }
        let changed = results.iter().any(|step| step["changed"] == true);
        let rolled_back = transaction && (!successful || !changed);
        if transaction {
            let finalize = if rolled_back {
                "rollbackTransaction"
            } else {
                "endTransaction"
            };
            let result = renderer.call(&self.app, finalize, &json!({})).await;
            if result["ok"] != true {
                return Ok(
                    json!({"ok":false,"results":results,"rolledBack":false,"error":result["error"]}),
                );
            }
        }
        let mut result = json!({"ok":successful,"results":results,"rolledBack":rolled_back});
        if transaction && !rolled_back {
            result["label"] = json!(label);
        }
        Ok(result)
    }
}

pub struct Server {
    access: Arc<Access>,
    discovery: PathBuf,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl Server {
    pub fn info(&self) -> Value {
        let Access { url, token, .. } = self.access.as_ref();
        json!({"running":true,"mcpUrl":format!("{url}/mcp?token={token}"),"token":token,"url":url})
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
        if fs::read(&self.discovery)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|data| data["url"] == self.access.url)
        {
            let _ = fs::remove_file(&self.discovery);
        }
    }
}

pub async fn start(app: AppHandle) -> Result<Server> {
    let folder = app.path().app_data_dir()?;
    let token_file = folder.join("command-server-token.txt");
    let token = if let Some(token) = fs::read_to_string(&token_file)
        .ok()
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
    {
        token
    } else {
        let token = uuid::Uuid::new_v4().simple().to_string();
        files::write(&token_file, token.as_bytes())?;
        token
    };
    let mut candidates = (37241..=37251).chain(std::iter::once(0));
    let listener = loop {
        let port = candidates.next().ok_or("命令服务绑定端口失败")?;
        match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => break listener,
            Err(error) if error.kind() == ErrorKind::AddrInUse => continue,
            Err(error) => return Err(error.into()),
        }
    };
    let port = listener.local_addr()?.port();
    let url = format!("http://127.0.0.1:{port}");
    let discovery = folder.join("command-server.json");
    files::write(
        &discovery,
        &serde_json::to_vec_pretty(&json!({
            "port":port,"token":token,"url":url,"file":discovery,"instructions":NOTICE
        }))?,
    )?;
    let _ = crate::ai_clients::shared_docs(&app);
    let access = Arc::new(Access {
        app,
        token,
        url,
        port,
    });
    let router = Router::new()
        .route("/ws", get(ws))
        .fallback(http)
        .with_state(access.clone());
    let task = tauri::async_runtime::spawn(async move {
        if let Err(error) = axum::serve(listener, router).await {
            eprintln!("命令服务：{error}");
        }
    });
    Ok(Server {
        access,
        task,
        discovery,
    })
}

fn failure(error: impl std::fmt::Display) -> Value {
    json!({"ok":false,"changed":false,"error":error.to_string()})
}

fn name(body: &Value) -> Option<&str> {
    body["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn json_reply(status: StatusCode, value: Value) -> Response {
    (
        status,
        [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Json(value),
    )
        .into_response()
}

async fn http(State(access): State<Arc<Access>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let method = parts.method;
    let path = parts.uri.path();
    if method == Method::OPTIONS {
        return (StatusCode::NO_CONTENT, [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
            (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST, OPTIONS"),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, "content-type, authorization, x-hao2d-token, mcp-session-id, mcp-protocol-version"),
            (header::ACCESS_CONTROL_MAX_AGE, "600"),
        ]).into_response();
    }
    if method == Method::GET && path == "/.well-known/mcp.json" {
        return json_reply(
            StatusCode::OK,
            json!({"servers":{"hao2d-editor":{"url":format!("{}/mcp",access.url)}}}),
        );
    }
    if !access.authorized(&parts.uri, &parts.headers) {
        return json_reply(StatusCode::UNAUTHORIZED, failure("token 无效"));
    }
    let read = async {
        let raw = to_bytes(body, LIMIT).await?;
        if raw.iter().all(u8::is_ascii_whitespace) {
            return Ok(json!({}));
        }
        Ok::<Value, Box<dyn std::error::Error + Send + Sync>>(serde_json::from_slice(&raw)?)
    };
    let value = match (method, path) {
        (Method::GET, "/health") => {
            json!({"ok":true,"service":"hao2d-command","port":access.port,"url":access.url})
        }
        (Method::GET | Method::POST, "/commands") => {
            let mut catalog = access.call("__catalog", &json!({})).await;
            catalog["instructions"] = json!(NOTICE);
            catalog
        }
        (Method::POST, "/command") => match read.await {
            Ok(body) => match name(&body) {
                Some(name) => access.call(name, &body["args"]).await,
                None => failure("请求缺少命令名 name"),
            },
            Err(error) => failure(error),
        },
        (Method::POST, "/batch") => match read.await {
            Ok(body) => access
                .batch(&body["commands"], &body)
                .await
                .unwrap_or_else(failure),
            Err(error) => failure(error),
        },
        (Method::POST, "/mcp") => return mcp(&access, &parts.headers, read.await).await,
        (Method::GET, "/events") => failure("事件流暂未提供：请用 POST /command 或 WebSocket /ws"),
        _ => {
            return json_reply(
                StatusCode::NOT_FOUND,
                failure(format!("没有这个端点：{path}")),
            )
        }
    };
    json_reply(StatusCode::OK, value)
}

async fn ws(
    State(access): State<Arc<Access>>,
    uri: Uri,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !access.authorized(&uri, &headers) {
        return json_reply(StatusCode::UNAUTHORIZED, failure("token 无效"));
    }
    upgrade
        .max_message_size(LIMIT)
        .max_frame_size(LIMIT)
        .on_upgrade(move |socket| socket_loop(access, socket))
}

async fn socket_loop(access: Arc<Access>, mut socket: WebSocket) {
    let hello =
        json!({"id":null,"hello":"hao2d-command","instructions":format!("{NOTICE}\n\n{PLAYBOOK}")});
    if socket
        .send(Message::Text(hello.to_string().into()))
        .await
        .is_err()
    {
        return;
    }
    while let Some(Ok(message)) = socket.recv().await {
        let body = match message {
            Message::Text(text) => serde_json::from_slice::<Value>(text.as_bytes()),
            Message::Binary(bytes) => serde_json::from_slice::<Value>(&bytes),
            Message::Close(_) => break,
            _ => continue,
        };
        let (id, mut result) = match body {
            Err(error) => (Value::Null, failure(error)),
            Ok(body) => {
                let id = body["id"].as_u64().map_or(Value::Null, |id| json!(id));
                let result = if body["batch"].is_array() {
                    access
                        .batch(&body["batch"], &body)
                        .await
                        .unwrap_or_else(failure)
                } else if let Some(name) = name(&body) {
                    let mut result = access.call(name, &body["args"]).await;
                    if name == "__catalog" {
                        result["instructions"] = json!(NOTICE);
                    }
                    result
                } else {
                    failure("消息缺少 name 或 batch")
                };
                (id, result)
            }
        };
        result["id"] = id;
        if socket
            .send(Message::Text(result.to_string().into()))
            .await
            .is_err()
        {
            break;
        }
    }
}

async fn mcp(access: &Access, headers: &HeaderMap, body: Result<Value>) -> Response {
    let body = match body {
        Ok(body) => body,
        Err(error) => {
            return json_reply(
                StatusCode::BAD_REQUEST,
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":error.to_string()}}),
            )
        }
    };
    let id = &body["id"];
    let method = body["method"].as_str().unwrap_or_default();
    let mut session_id = None;
    let response = match method {
        "initialize" => {
            session_id = Some(uuid::Uuid::new_v4().simple().to_string());
            json!({"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"hao2d-editor","version":"0.1.0"},"instructions":format!("{NOTICE}\n\n{PLAYBOOK}")})
        }
        "ping" => json!({}),
        "tools/list" => {
            let reply = access.call("__mcpTools", &json!({})).await;
            json!({"tools":reply["data"].as_array().cloned().unwrap_or_default()})
        }
        "tools/call" => {
            let params = &body["params"];
            let reply = access
                .call(name(params).unwrap_or_default(), &params["arguments"])
                .await;
            let ok = reply["ok"] == true;
            let text = if ok {
                let values = [
                    reply["message"].as_str().unwrap_or_default().to_owned(),
                    reply
                        .get("data")
                        .and_then(|value| serde_json::to_string_pretty(value).ok())
                        .unwrap_or_default(),
                ];
                values
                    .into_iter()
                    .filter(|value| !value.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n")
            } else {
                reply["error"].as_str().unwrap_or("命令执行失败").to_owned()
            };
            json!({"content":[{"type":"text","text":text}],"isError":!ok})
        }
        _ if id.is_null() => return StatusCode::ACCEPTED.into_response(),
        _ => {
            return json_reply(
                StatusCode::OK,
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":format!("Method not found: {method}")}}),
            )
        }
    };
    let payload = json!({"jsonrpc":"2.0","id":id,"result":response});
    let wants_sse = headers
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("text/event-stream"));
    let mut response = if wants_sse {
        Response::builder()
            .header(header::CONTENT_TYPE, "text/event-stream")
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(format!("event: message\ndata: {payload}\n\n")))
            .unwrap()
    } else {
        json_reply(StatusCode::OK, payload)
    };
    if let Some(session_id) = session_id {
        response
            .headers_mut()
            .insert("mcp-session-id", session_id.parse().unwrap());
    }
    response
}
