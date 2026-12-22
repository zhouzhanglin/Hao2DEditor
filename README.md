![截图](./screenshot.png)

# Hao2D Editor

> 免费、轻量、跨平台的 2D 骨骼动画编辑器 · A free, lightweight 2D skeletal animation editor
>
> 使用手册: [wiki/index.md](wiki/index.md) （安装、界面、工具、教程、导入导出、AI 接入）

---

## 参考项目 release 1.0.3

- 支持物理约束（Physics）
- 支持 Three.js 运行库与 Three.js 预览
- 修复 RuntimeIK：从 Spine 烘焙来的动画不再被 Hao2D 的 IkSolver 二次求解
- 预览页跟随编辑器语言（简体中文 / English）
- 运行时（pixi）预览补齐换装、显隐、显示下标、嵌套子骨架面板
- `resources/runtimes` 提供压缩版 `hao2d-pixi.js` / `hao2d-three.js`（只含 hao2d 功能）

---

## 中文简介

**Hao2D Editor** 是一款**完全免费**的 2D 骨骼动画编辑器，基于 Rust / Tauri、TypeScript、React 和 PixiJS 构建。Rust 负责桌面服务和部分计算，计算引擎也可编译为 WebAssembly。

它覆盖网格蒙皮与 FFD 自由变形、IK / 变换 / 路径约束、物理约束、曲线编辑器、时间轴与实时预览，可直接导入 **Spine**、**DragonBones** 工程及 PSD 分层文件；导出侧支持 Spine 4.3 JSON + atlas、Unity `.hao2d`（含图集/材质）、自研运行时数据（pixi / Three.js）以及 MP4 视频。编辑器内置本地 HTTP / WebSocket 接口，配合 `docs/ai-command-api.md` 和 `resources/skills` 里的技能文档，AI 工具可以脚本化完成建模与动画。

相比 DragonBones（已停止维护），它持续更新、双格式互通；相比 Spine（商业授权），它零成本、无节点限制。

### 主要能力

- **编辑**：骨骼 / 插槽 / 皮肤、网格蒙皮、FFD（含权重网格）、IK / 变换 / 路径约束、物理约束、曲线编辑器、时间轴、自动关键帧、撤销重做、多语言界面。
- **导入**：Spine 4.x（JSON + atlas + 图片）、DragonBones（`_ske.json` / `_tex.json`）、PSD 分层文件。
- **导出**：
  - Spine 4.3：`*.json` + `*.atlas` + 图集页；
  - Unity：`.hao2d` + 图集页 + 材质配置；
  - 运行时数据：`*_ske.json` + `*_atlas.json` + 图集页，供 `hao2d-pixi.js` / `hao2d-three.js` 直接加载；
  - Three.js：在运行时数据之外附 `hao2d-three.js` 与 `demo.html`；
  - MP4：通过 ffmpeg 逐帧编码（可选，见下文）。
- **预览**：Spine / 运行时（pixi）/ Three.js 预览页，以及使用 HaoEngineCpp 的 Native 桌面窗口。
- **运行库**：`resources/runtimes/hao2d-pixi.js` 与 `hao2d-three.js` 是压缩后的单文件，**只包含 hao2d 功能**；pixi.js / three.js 由宿主提供（先挂到全局 `PIXI` / `THREE`），便于游戏工程复用已有依赖。
- **AI**：本地 HTTP / WebSocket 接口 + AI 命令 API + 技能文档，支持从外部脚本驱动导入、编辑、导出与预览。

### 运行时数据与预览

`resources/runtimes` 随安装包分发（macOS 位于 `Hao2D Editor.app/Contents/Resources/runtimes/`，Windows 位于安装目录的 `resources/runtimes/`）：

| 文件 | 全局对象 | 前置依赖 |
| :--- | :--- | :--- |
| `hao2d-pixi.js` | `Hao2dRuntime` | 宿主先加载 pixi.js v8，提供全局 `PIXI` |
| `hao2d-three.js` | `Hao2dThreeRuntime` | 宿主先加载 three.js，提供全局 `THREE` |

两份文件都是 minified 单文件；版本号各自记录在 `resources/runtimes/versions.json`，与编辑器 `package.json` 的版本独立 —— 只有运行库代码更新时才升对应版本。运行时全局对象也暴露 `RUNTIME_VERSION`，宿主可据此核对加载的是哪一份；编辑器里「导出运行时数据」/「导出 Three.js」会产出配套的 `*_ske.json`、`*_atlas.json` 和图集页。

「导出 Three.js」附带的 `demo.html` 同样只含 hao2d 逻辑：页面优先使用已有的 `window.THREE`，没有才从 CDN 取 three；离线部署时请把 three 换成本地构建，并确保在加载 `hao2d-three.js` 之前挂好全局 `THREE`。

### Native 预览

在「导出运行时数据」对话框点击 **Native**。编辑器会将当前工程编译到临时目录，启动 HaoEngineCpp 的 `hao_runner`，由 C++ Hao2D 播放器和引擎渲染器绘制。再次启动会替换上一次预览，方形停止按钮或关闭原生窗口可结束预览。

先编译相邻的 HaoEngineCpp 项目。

```sh
cmake -S ../HaoEngineCpp -B ../HaoEngineCpp/build-hao2d-preview -DCMAKE_BUILD_TYPE=Release
cmake --build ../HaoEngineCpp/build-hao2d-preview --target hao_runner --config Release
```

也可以在启动编辑器前用 `HAO_RUNNER_PATH` 指定可执行文件的绝对路径。运行器须支持 `--hao2d-preview`。打包时可将对应平台的运行器放入 `resources/native-runners/`。

原生窗口提供可收起的控制面板，可选择骨架、动画和皮肤，控制播放、重播、进度、速度、循环与画面适配。面板跟随编辑器语言。也可用空格暂停或继续，S 切换骨架，A 切换动画，K 切换皮肤，F 适配画面，滚轮缩放，拖动平移，Esc 关闭。

---

## English Overview

**Hao2D Editor** is a **completely free** 2D skeletal animation editor built with Rust, Tauri, TypeScript, React, and PixiJS.

It covers mesh skinning, weighted FFD, IK / transform / path / physics constraints, curve editing, timeline, and real-time preview. Import **Spine**, **DragonBones**, and layered PSD files; export Spine 4.3 JSON + atlas, Unity `.hao2d` (with atlas/material), standalone runtime data for **pixi** and **three.js**, or MP4 video. A built-in local HTTP / WebSocket API plus the AI command docs and skill files let external tools script the whole workflow.

The bundled runtimes live in `resources/runtimes` (`hao2d-pixi.js`, `hao2d-three.js`). They are minified, hao2d-only single files; the host supplies `PIXI` or `THREE` from its own dependency set.

Unlike DragonBones (no longer maintained), Hao2D stays updated and bridges both ecosystems. Unlike Spine (paid licensing), it costs nothing.

### Build from source

Install Node.js 20+ and a Rust toolchain with the Tauri platform prerequisites. Add the WebAssembly target before building.

```bash
rustup target add wasm32-unknown-unknown
npm ci
npm run dev          # Tauri desktop development
npm run package:mac  # package macOS (.app / .dmg)
npm run package:win  # package Windows (.exe / .msi)
npm run package:all  # package macOS and Windows
```

See the Chinese section below for testing, packaging, and runtime builds.

---

## 与 DragonBones / Spine 对比

| 对比项 | **Hao2D Editor** | DragonBones | Spine |
| :--- | :---: | :---: | :---: |
| 价格 | **完全免费** | 免费 | 商业付费授权 |
| Windows / macOS | ✅ | ✅ | ✅ |
| 网格蒙皮 + FFD 变形 | ✅ | ✅ | ✅ |
| IK / 变换 / 路径约束 | ✅ | 部分 | ✅ |
| 物理约束 | ✅ | ✕ | ✅ |
| 导入 Spine 数据 | ✅ | ✕ | — |
| 导入 DragonBones 数据 | ✅ | — | ✕ |
| 导入 PSD 分层 | ✅ | ✕ | ✕ |
| 内置 Three.js 运行库 / 预览 | ✅ | ✕ | 官方 runtime 另装 |
| AI 脚本接口（HTTP / WS） | ✅ 内置 | ✕ | ✕ |
| 授权与节点限制 | **无** | 无 | 按授权收费 |

> **一句话总结**：想要 Spine 的能力、DragonBones 的免费，又不想被授权和停更困住 —— 用 Hao2D Editor。

---

## 从源码构建

### 环境要求

- Node.js 20+ 和 npm
- Rust 工具链（含 Cargo）及 `wasm32-unknown-unknown` 目标
- Tauri 对应平台的系统依赖。macOS 需要 Xcode 命令行工具，Windows 需要 MSVC 构建工具和 WebView2。

### 1. 安装依赖

```bash
rustup target add wasm32-unknown-unknown
npm ci
```

### 2. 开发模式

```bash
npm run dev
```

Tauri 会启动 Vite 开发服务器。启动过程会准备预览资源、可选的 ffmpeg 和 Rust WebAssembly 引擎。

只调试渲染层 UI 时可以运行 `npm run dev:web`，在浏览器打开 Vite 提供的地址。浏览器模式无法使用桌面原生服务。

### 3. 生产构建与打包

```bash
npm run package:mac   # 打包 macOS（.app / .dmg）
npm run package:win   # 打包 Windows（.exe / .msi；非 Windows 需安装 cargo-xwin、nsis 与 x86_64-pc-windows-msvc 目标）
npm run package:all   # 依次打包 macOS 与 Windows
```

打包命令会先准备浏览器依赖、Pixi / Three.js 运行库，再执行 Tauri 构建。仅构建前端与运行库产物可运行 `npm run build`。前端产物位于 `out/web/`，桌面安装包通常位于 `src-tauri/target/release/bundle/`（交叉编译时位于 `src-tauri/target/<target>/release/bundle/`）。构建和签名需满足目标平台的 Tauri 要求。

### 4. 检查与测试

```bash
npm run typecheck
npm test
cargo test --locked --manifest-path engine/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml
npm run bench:engine
```

`npm run build:engine` 可单独生成 WebAssembly 引擎。生成文件位于 `src/generated/`。

### 5. 单独生成运行库

```bash
npm run copy-vendor
npm run build:hao2d-runtime
npm run build:threejs-runtime
npm run build:runtimes
```

预览用的生成文件位于 `src/main/preview/`。分发用的压缩运行库位于 `resources/runtimes/`。正常执行 `npm run build` 或 `npm run package:*` 时会自动生成这些文件。

### 6. 可选的 MP4 导出

桌面版通过 ffmpeg 编码视频。可使用 `HAO2D_FFMPEG` 指定可执行文件的绝对路径，也可将 ffmpeg 放在 `resources/ffmpeg/<mac|win|linux>/` 下，或安装到系统 PATH。安装可选依赖 `ffmpeg-static` 后，开发和构建流程会尝试将其复制到资源目录。缺少 ffmpeg 时仍可构建编辑器，视频导出会提示错误。

### 文档说明

[使用手册](wiki/index.md)及配图来自 Electron 参考项目，保留了原有操作说明和截图。桌面菜单、系统对话框和打包方式可能随 Tauri 版本有所不同。AI 协议与工作流见 [命令接口](docs/ai-command-api.md)和 [AI 工作手册](docs/ai-playbook.md)。
