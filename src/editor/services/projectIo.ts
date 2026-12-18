import { getPlatform, baseName, dirName, joinPath, stripExtension } from '../platform'
import { t } from '@i18n'
import { AI_TRANSPORT_NOTICE } from '@shared/commandTypes'
import { AI_COMMAND_API_DOC, AI_PLAYBOOK } from '@shared/aiGuides'
import type { Platform } from '../platform'
import {
  parseProject,
  projectNameFromPath,
  serializeProject,
  migrateLegacyProjectExtension,
  LEGACY_PROJECT_EXTENSIONS,
  PROJECT_EXTENSION
} from '@core/codec/projectJson'
import { decompileAsset } from '@core/codec/decompile'
import type { AuthoringImage, EditorDocument } from '@core/model/authoring'
import { importSpine } from '@importers/spine'
import { importDragonBoneProject } from '@importers/dragonBones'
import { parseSpineAtlas } from '@importers/atlasSpine'
import { dbTextureNames, parseDbTextureJson, type DbTextureJson } from '@importers/dragonBonesAtlas'
import { dbTextureJsonOf, detectSkeletonFormat } from '@importers/detect'
import type { ImportFormat } from '@importers/detect'
import { registerLooseImages } from '@importers/looseImages'
import { ASSET_DIR, copyAssets, planAssetCopies, resolveImagePaths } from './projectAssets'
import { rebaseAssetFolderSnapshot } from './assetFolderSync'
import { openPsdDialog, parsePsdAt } from './psdImport'
import type { AtlasRegion, PageSizes } from '@importers/uv'
import { DEFAULT_PROJECT_NAME, useProjectStore } from '../store/projectStore'
import { useModeStore } from '../store/modeStore'
import { useSelectionStore } from '../store/selectionStore'
import { useTimelineStore } from '../store/timelineStore'
import { useToolStore } from '../store/toolStore'
import { useSettingsStore } from '../store/settingsStore'
import { getActiveScene } from '../activeScene'
import { releaseDocumentAssets } from './assetCache'
import type { BatchFile, SkillInfo, SkillTargetState } from '@shared/ipcTypes'

export interface IoResult {
  ok: boolean
  message: string
  warnings?: string[]
}

/**
 * 导入外部骨架（Spine / DragonBones）的落点：
 *
 * - `newProject`：整份替换当前文档（老行为，也是没得选时的默认）；
 * - `currentProject`：**并入当前工程**，追加成新骨架（多骨架工程的骨架栏里能看到）。
 */
export type ImportTarget = 'newProject' | 'currentProject'

type ImportTargetOpener = (kind: string) => Promise<ImportTarget | null>

let importTargetOpener: ImportTargetOpener | null = null

/**
 * 注册「导入到哪儿」弹窗（App 挂载时注册，传 null 注销）。
 *
 * 服务层拿不到 React 状态，用回调把选择交回 UI —— 与 `setPsdDialogOpener` 同一套路，
 * 这样菜单、拖入、AI 三条入口共用同一份确认逻辑。
 */
export function setImportTargetDialogOpener(opener: ImportTargetOpener | null): void {
  importTargetOpener = opener
}

/** 问用户落到哪儿；没注册弹窗（无 UI / 测试）时按老行为「新建工程」 */
async function askImportTarget(kind: string): Promise<ImportTarget | null> {
  if (!importTargetOpener) return 'newProject'
  return importTargetOpener(kind)
}

/**
 * 工程文件过滤器。除了新后缀 `.hao2dproj`，也放开旧的 `.hao2d.proj` 与 `.json`，
 * 这样早期存下来的工程仍然能在文件对话框里选到（解析只看内容，不看后缀）。
 */
function projectFilter(): { name: string; extensions: string[] }[] {
  return [{ name: t('Hao2D 工程'), extensions: [PROJECT_EXTENSION, ...LEGACY_PROJECT_EXTENSIONS] }]
}

/** 保存对话框里的默认文件名：优先用骨架名，为空时用 project */
function defaultFileName(armatureName: string): string {
  const name = armatureName.trim()
  return `${name.length > 0 ? name : 'project'}.${PROJECT_EXTENSION}`
}

function fail(message: string): IoResult {
  console.error(`[hao2d] ${message}`)
  return { ok: false, message }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** JSON 解析失败折成可读提示，不让异常冒成未处理拒绝（界面上会表现为「点了没反应」） */
function parseJsonText(text: string): { ok: true; json: unknown } | { ok: false; message: string } {
  try {
    return { ok: true, json: JSON.parse(text) as unknown }
  } catch (error) {
    return { ok: false, message: t('JSON 解析失败：{0}', [describeError(error)]) }
  }
}

/** 读取图集引用的图片，优先使用 atlas 所在目录中的相对文件名。 */
async function resolvePageImages(
  pageNames: readonly string[],
  dir: string,
  entries: Awaited<ReturnType<ReturnType<typeof getPlatform>['listDir']>>,
  droppedImages: readonly string[] = []
): Promise<{ pageSizes: PageSizes; pageImages: Record<string, string> }> {
  const platform = getPlatform()
  const pageSizes: PageSizes = {}
  const pageImages: Record<string, string> = {}
  const candidates = [
    ...entries.filter((entry) => !entry.isDirectory).map((entry) => entry.path),
    ...droppedImages
  ].filter((path) => IMAGE_EXT_RE.test(path))
  const paths = pageNames.map((page) => {
    const normalized = page.replace(/\\/g, '/')
    if (normalized.includes('/')) {
      const parts = normalized.split('/')
      return parts.every((part) => part && part !== '..' && part !== '.' && !part.includes(':'))
        ? joinPath(dir, normalized)
        : undefined
    }
    const name = normalized.toLowerCase()
    const stem = stripExtension(name)
    return candidates.find((path) => baseName(path).toLowerCase() === name) ??
      candidates.find((path) => stripExtension(baseName(path)).toLowerCase() === stem)
  })
  const uniquePaths = [...new Set(paths.filter((path): path is string => Boolean(path)))]
  const infos = uniquePaths.length > 0 ? await platform.imageInfo(uniquePaths) : []
  const byPath = new Map(infos.map((info) => [info.path, info]))
  for (const [index, page] of pageNames.entries()) {
    const path = paths[index]
    const info = path ? byPath.get(path) : undefined
    if (!info || info.width <= 0 || info.height <= 0) continue
    pageSizes[page] = { width: info.width, height: info.height }
    pageImages[page] = info.path
  }
  return { pageSizes, pageImages }
}

function missingAtlasWarnings(pageNames: readonly string[], pageImages: Record<string, string>): string[] {
  const missing = pageNames.filter((page) => !Object.hasOwn(pageImages, page))
  return missing.length ? [t('图集页 {0} 读不出内容（源图缺失或无法读取）', missing.join(' / '))] : []
}

const SPINE_ATLAS_EXT_RE = /\.atlas(\.txt)?$/i

function pickSpineAtlas(jsonPath: string, paths: readonly string[]): string | undefined {
  const stem = stripExtension(baseName(jsonPath)).toLowerCase()
  return paths.find((path) => baseName(path).replace(SPINE_ATLAS_EXT_RE, '').toLowerCase() === stem) ?? paths[0]
}

/**
 * 无弹窗的快捷新建（浏览器预览 / 测试用）：走 store 的 `reset()` ——
 * 默认项目名 `hao2dProject` + 一根 root，与「新建项目」弹窗的结果完全一致。
 */
export function newProject(): IoResult {
  // 先丢掉上个项目的图片 / 图集内存，再换文档（顺序原因见 releaseDocumentAssets）
  releaseDocumentAssets()
  useProjectStore.getState().reset()
  // 选中态里的皮肤名属于**上个工程**：不清掉会带着一个本工程里不存在的皮肤往下走
  useSelectionStore.getState().select({ skin: '' })
  return { ok: true, message: t('已新建项目（含根骨骼 root）') }
}

/**
 * 上次打开的工程：取最近列表第一条，并确认文件仍然存在。
 * 返回 null 表示没有历史记录、或文件已被移动 / 删除（此时保持空白工程）。
 */
/**
 * 项目名 → 可以直接当**文件 / 文件夹名**的一段（项目名会同时当工程文件名与「创建文件夹」的目录名）。
 *
 * 处理的不只是 Windows / POSIX 的非法字符，还包括几个跨平台会踩到的边角：
 * - 控制字符（`\u0000-\u001f`）：NTFS 与多数同步盘直接拒绝；
 * - 结尾的点 / 空格：Windows 会静默把它们吃掉，导致「输入的名字」和「建出来的目录」对不上；
 * - 纯点号（`.` / `..`）与空串：会指向上级目录或根本建不出来，退回 `project`；
 * - Windows 保留设备名（CON / PRN / AUX / NUL / COM1-9 / LPT1-9）：加前缀 `_` 避开。
 */
function sanitizeSegment(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f]/g, '_')
    .replace(/[\\/:*?"<>|]/g, '_')
    // Windows 不允许以点或空格结尾（`name.` 会被吃成 `name`）
    .replace(/[. ]+$/g, '')
    .trim()
  if (cleaned.length === 0) return ''
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned)) return `_${cleaned}`
  return cleaned
}

/** 工程文件名（不含扩展名） */
function safeFileName(name: string): string {
  return sanitizeSegment(name) || 'project'
}

/** 文件夹名（「创建文件夹」用的子目录名）；与文件名同一套清理规则，导出的路径预览也用它 */
export function safeFolderName(name: string): string {
  return sanitizeSegment(name) || 'project'
}

/**
 * 工程文件最终落在哪儿：
 * - `createFolder = true`：`<dir>/<文件夹名>/<文件名>.hao2dproj`（父目录由主进程写文件时递归创建）；
 * - 否则：`<dir>/<文件名>.hao2dproj`。
 *
 * 弹窗里的路径预览与真正落盘共用这一份规则，避免「看的是一个地方、写的是另一个地方」。
 */
export function projectPathIn(dir: string, name: string, createFolder: boolean): string {
  const file = `${safeFileName(name)}.${PROJECT_EXTENSION}`
  return createFolder ? joinPath(joinPath(dir, safeFolderName(name)), file) : joinPath(dir, file)
}

/**
 * 新建项目（「新建项目」弹窗确认后调用）：重置工程 → 记住项目名与保存位置 → **立刻写出**工程文件。
 *
 * `createFolder = true` 时先落进 `<dir>/<文件夹名>/`（目录随写文件一并递归创建）；
 * 默认 false 保持 AI 命令 `createProject` 与老调用点「直接写在 dir 下」的行为不变。
 * 新项目的图片池是空的：图片留给后面的「导入图片 / 导入 Spine / 导入 DragonBones」。
 */
export async function createProjectAt(
  name: string,
  dir: string,
  frameRate?: number,
  createFolder = false
): Promise<IoResult> {
  const platform = getPlatform()
  const trimmed = name.trim()
  if (trimmed.length === 0) return fail(t('项目名不能为空'))
  if (!dir) return fail(t('请先选择保存位置'))
  const path = projectPathIn(dir, trimmed, createFolder)

  // 新项目的图片池是空的：先把上个项目占着的图片 / 图集内存放掉，再换文档
  releaseDocumentAssets()
  const store = useProjectStore.getState()
  store.reset()
  // 同 newProject：皮肤选中态是上个工程的，别带进新工程
  useSelectionStore.getState().select({ skin: '' })
  // 帧率：用户选的（24/30/60）优先，否则退回默认的 30（与 createEmptyDocument 一致）
  const fps = frameRate && frameRate > 0 ? frameRate : 30
  if (fps !== useProjectStore.getState().document.frameRate) {
    useProjectStore.setState((s) => ({
      document: { ...s.document, frameRate: fps },
      skeletons: s.skeletons.map((skeleton) => ({ ...skeleton, frameRate: fps }))
    }))
  }
  store.setProjectInfo({ projectName: trimmed, projectPath: path })
  const saved = await saveProject(false)
  if (!saved.ok) return saved
  return {
    ok: true,
    message: t('已新建项目「{0}」：{1}', [trimmed, baseName(path)]),
    warnings: saved.warnings
  }
}

export async function lastProject(): Promise<string | null> {
  const platform = getPlatform()
  const [latest] = await platform.recentList()
  if (!latest) return null
  return (await platform.exists(latest)) ? latest : null
}

export async function openProject(): Promise<IoResult> {
  const platform = getPlatform()
  const picked = await platform.pickFiles({ filters: projectFilter(), multi: false })
  if (picked.length === 0) return { ok: false, message: t('已取消') }
  return openProjectAt(picked[0])
}

/**
 * 打开指定路径的工程（最近打开列表也用这个入口）。
 *
 * 失败时**不会**动当前文档：先完整读取 + 解析成功，再替换 store，
 * 因此不需要回滚逻辑，也不会出现「打开失败但工程已被清空」的情况。
 */
/**
 * 把 AI 接入所需的「说明书 + 手册 + 连接信息」写出到工程目录的 **ai/ 子目录**：
 * - hao2d-ai-command-api.md：命令接口文档（让 AI 工具开箱即用地知道怎么调，免配置、免 MCP）
 * - hao2d-ai-playbook.md：动画制作手册（坐标/单位约定、工作循环、食谱、常见坑）
 * - hao2d-ai-server.json：当前命令服务的 url + token（每次保存/打开刷新，保证与服务实况一致；
 *   url 本身跨重启已稳定，见 main/commandServer.ts 的固定端口 + 持久化 token）
 *
 * 收进 ai/ 子目录而不撒在工程根：AI 工具打开文件夹一眼锁定，不和工程文件 / 图片混放。
 * 这样 Codex / CodeBuddy 这类在本工程目录里干活的 AI 工具，打开文件夹就能直接上手，
 * 不用配 MCP、也不用手粘提示词。文档本身已说明「优先读工程 ai/ 目录下的 hao2d-ai-server.json」。
 *
 * `force` 由「打开工程」传 true：文档与连接信息本来每次都重写，Skill 副本也一并强制刷新，
 * 并把 `ai/skills/` 下别的 Skill 旧目录清掉 —— 工程里留一份过期手册，AI 会照着旧做法执行。
 */
const AI_DIR_NAME = 'ai'
const AI_API_DOC_NAME = 'hao2d-ai-command-api.md'
const AI_PLAYBOOK_NAME = 'hao2d-ai-playbook.md'
const AI_SERVER_INFO_NAME = 'hao2d-ai-server.json'
const AI_SKILLS_DIR_NAME = 'skills'
/** 记录已复制到工程里的 Skill 版本，避免每次保存都重写 ~30KB */
const AI_SKILL_MARKER_NAME = '.hao2d-skill.json'
/** 客户端已装同版本时，工程里只留这个指路文件（不放副本） */
const AI_SKILL_POINTER_NAME = 'README.md'

async function exportAiCompanionFiles(projectDir: string, force = false): Promise<void> {
  if (!projectDir) return
  const platform = getPlatform()
  // writeText 在主进程侧会自动建目录：ai/ 不存在也没关系
  const aiDir = joinPath(projectDir, AI_DIR_NAME)
  // 文档 + 手册：构建期内联进 bundle（见 @shared/aiGuides），保存 / 打开工程时随工程落一份离线副本
  await platform.writeText(joinPath(aiDir, AI_API_DOC_NAME), AI_COMMAND_API_DOC)
  await platform.writeText(joinPath(aiDir, AI_PLAYBOOK_NAME), AI_PLAYBOOK)
  // 连接信息：命令服务在跑才写（拿得到当前有效、没过期的 url + token）
  const mcp = await platform.aiMcpInfo()
  if (mcp.ok && mcp.data.running) {
    const payload = {
      url: mcp.data.url,
      token: mcp.data.token,
      updatedAt: new Date().toISOString(),
      // 通信指引：AI 读连接信息时同步读到「别用 curl」（与 MCP instructions、GET /commands 顶层一致）
      instructions: AI_TRANSPORT_NOTICE,
      note: '由 Hao2DEditor 在保存/打开工程时自动生成（工程 ai/ 目录）。编辑器关闭后命令服务停止、token 失效；重新打开编辑器并保存/打开工程即可刷新本文件。'
    }
    await platform.writeText(joinPath(aiDir, AI_SERVER_INFO_NAME), `${JSON.stringify(payload, null, 2)}\n`)
  }
  await exportAiSkillCopy(projectDir, force)
}

/** 客户端已装同版本时，工程里只留这个指路文件，不放副本 */
function skillPointerMarkdown(skill: SkillInfo, installed: SkillTargetState[]): string {
  const where = installed
    .map((target) => `- ${target.label}：\`${joinPath(target.path, skill.dirName)}\``)
    .join('\n')
  return [
    '# AI Skill 不在工程内（本机客户端已有）',
    '',
    `本机已经在 AI 客户端安装了 \`${skill.name}\`${skill.version ? ` v${skill.version}` : ''}，客户端会自动加载它。`,
    '因此本工程**不再保留副本**：同一份手册读两遍只会多占上下文，版本不一致时还会互相冲突。',
    '',
    '已安装位置（本机路径，仅供排查）：',
    where,
    '',
    '换机器、或把工程共享给没装这个 Skill 的同事时：打开「文件 → AI 接入…」面板，',
    '勾选「客户端已装同版本时也复制」，再保存一次工程即可把副本写回来。',
    ''
  ].join('\n')
}

/** 删掉工程里的旧副本（逐文件删；没有删目录的 IPC，空目录留着无害） */
async function removeSkillCopy(platform: Platform, targetDir: string, markerPath: string): Promise<void> {
  const entries = await platform.listDir(targetDir, true)
  for (const entry of entries) {
    if (!entry.isDirectory) await platform.deleteFile(entry.path)
  }
  await platform.deleteFile(markerPath)
}

/**
 * 把随包 AI Skill 复制到 `<工程>/ai/skills/<name>/`（**客户端已有同版本时不留副本**）。
 *
 * 为什么要往工程里放一份：Codex 这类「在工作区里干活」的 AI 只读当前文件夹，
 * 看不到 `~/.codebuddy/skills`；工程里带一份，打开文件夹就能上手。
 *
 * 但客户端已经加载了同版本 Skill 时，副本纯属重复：同一份手册读两遍白占上下文，
 * 版本不一致时还会互相冲突。所以这时只写一个 `ai/skills/README.md` 指路，
 * 并把可能存在的旧副本清掉。真想留副本（共享给同事 / 换机器）就打开
 * 设置项 `aiSkillAlwaysCopyProject`。
 *
 * 成本控制：
 * - 面板开关 `aiSkillInProject` 关掉就完全不写；
 * - 版本 + 文件数没变就跳过（复用 `.hao2d-skill.json`），保存工程是高频动作；
 * - **打开工程时 `force` 为真**：版本号没跟着改、内容却变了（改手册忘了 bump 版本）
 *   是最常见的「工程里躺着一份旧手册」，打开时无条件刷一遍就不会踩；
 * - 复制失败（工程目录只读等）只记日志，不阻断保存。
 */
async function exportAiSkillCopy(projectDir: string, force = false): Promise<void> {
  if (!projectDir) return
  const settings = useSettingsStore.getState()
  if (!settings.aiSkillInProject) return
  try {
    const platform = getPlatform()
    const info = await platform.aiSkillsInfo()
    if (!info.ok || !info.data.exists || !info.data.skills.length) return
    const skill = info.data.skills[0]
    const skillsDir = joinPath(joinPath(projectDir, AI_DIR_NAME), AI_SKILLS_DIR_NAME)
    const targetDir = joinPath(skillsDir, skill.dirName)
    const markerPath = joinPath(skillsDir, AI_SKILL_MARKER_NAME)
    const readmePath = joinPath(skillsDir, AI_SKILL_POINTER_NAME)

    // 客户端已装「同版本」→ 工程里不留副本。版本不同（客户端是旧的）时照常复制：
    // 随包那份更新，清掉反而更差。
    const sameVersion = info.data.targets.filter((target) =>
      Boolean(skill.version && target.installed && target.installedVersion === skill.version)
    )
    if (sameVersion.length > 0 && !settings.aiSkillAlwaysCopyProject) {
      await removeSkillCopy(platform, targetDir, markerPath)
      await platform.writeText(readmePath, skillPointerMarkdown(skill, sameVersion))
      return
    }

    // 要留副本：先删掉指路 README，否则「不在工程内」和「这就是副本」互相矛盾
    await platform.deleteFile(readmePath)

    // 先 exists 再读：readText 读不到会走主进程的 error 分支，白白在日志里刷一条
    // force（打开工程）时跳过这层快速返回，无条件重写一遍
    const markerText = (await platform.exists(markerPath)) ? await platform.readText(markerPath) : ''
    if (!force && markerText) {
      try {
        const marker = JSON.parse(markerText) as { version?: string; files?: number }
        if (marker.version === (skill.version ?? '') && marker.files === skill.files) return
      } catch {
        // 标记文件损坏：当作没写过，下面整份重写
      }
    }

    const entries = await platform.listDir(skill.path, true)
    if (typeof platform.copyFiles === 'function') {
      const copies = entries
        .filter((entry) => !entry.isDirectory)
        .map((entry) => ({ from: entry.path, to: joinPath(targetDir, entry.relativePath) }))
      if (copies.length === 0) return
      const results = await platform.copyFiles(copies)
      const failed = results.find((result) => result.status === 'failed')
      if (failed) throw new Error(`${failed.from}: ${failed.error ?? ''}`)
    } else {
      const files: BatchFile[] = []
      for (const entry of entries) {
        if (entry.isDirectory) continue
        const bytes = await platform.readBinary(entry.path)
        if (!bytes || bytes.length === 0) continue
        files.push({ path: joinPath(targetDir, entry.relativePath), bytes })
      }
      if (files.length === 0) return
      // writeBatch 会按目标路径自动建目录
      await platform.writeBatch(files)
    }
    const marker = {
      name: skill.name,
      version: skill.version ?? '',
      files: skill.files,
      updatedAt: new Date().toISOString(),
      note: '由 Hao2DEditor 自动生成：随包 AI Skill 的副本。源码在 App 的 resources/skills，改这里不会同步回去。'
    }
    await platform.writeText(markerPath, `${JSON.stringify(marker, null, 2)}\n`)
    if (force) await pruneStaleSkillDirs(platform, skillsDir, skill.dirName)
  } catch (error) {
    console.warn('[hao2d] 复制 AI Skill 到工程失败：', error)
  }
}

/**
 * 清掉 `ai/skills/*` 里**不是当前 Skill** 的旧目录（只在打开工程时做）。
 *
 * 典型残留：Skill 改过名 / 拆成两个之后，工程里那份老目录会一直被 AI 当权威手册读，
 * 与新版并存时会给出互相矛盾的做法。逐文件删（没有删目录的 IPC），空目录留着无害。
 */
async function pruneStaleSkillDirs(platform: Platform, skillsDir: string, keepName: string): Promise<void> {
  const entries = await platform.listDir(skillsDir, false)
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name === keepName) continue
    const files = await platform.listDir(entry.path, true)
    for (const file of files) {
      if (!file.isDirectory) await platform.deleteFile(file.path)
    }
  }
}

export async function openProjectAt(path: string): Promise<IoResult> {
  const platform = getPlatform()
  const text = await platform.readText(path)
  if (!text) return fail(t('无法读取工程文件：{0}', path))

  // 解析失败也要走 fail 分支：启动时自动打开上次工程，坏文件不能把启动流程带崩
  let parsed: ReturnType<typeof parseProject>
  try {
    parsed = parseProject(text)
  } catch (error) {
    return fail(t('工程文件解析失败：{0}', error instanceof Error ? error.message : String(error)))
  }
  // 工程自带的图片存的是相对路径（images/xxx）：按工程文件所在目录解析成绝对路径，
  // 之后预览 / 渲染 / 导出都按绝对路径读文件，不用再关心工程被移到哪里
  // 图片池由全部骨架共享：解析一次，再把同一份指给每个骨架
  const pool = resolveImagePaths(parsed.skeletons[parsed.activeSkeleton]?.images ?? [], dirName(path))
  // 资源面板的缩略图走 hao2d-file:// 协议，主进程只允许读**已登记资源根**以内的文件；
  // 打开工程只读了 JSON，从不登记图片目录 → 缩略图全部被 403 拒绝，变成破图
  //（视口不受影响：那边走 readBinary → blob:，不经过协议）。
  // 这里把工程目录与每张图片所在目录补登记：图片在工程目录内时是同一个根，
  // 老工程引用外部目录的图片也能正常显示。
  const roots = new Set<string>()
  const projectDir = dirName(path)
  if (projectDir) roots.add(projectDir)
  for (const image of pool) {
    const dir = dirName(image.path)
    if (dir) roots.add(dir)
  }
  for (const dir of roots) await platform.registerAssetRoot(dir)
  useProjectStore
    .getState()
    .setProject(
      parsed.skeletons.map((skeleton) => ({ ...skeleton, images: pool })),
      parsed.activeSkeleton,
      path,
      false
    )
  useProjectStore.getState().setWarnings(parsed.warnings)
  // 项目名随文件走：老工程没有 projectName 字段 → 用**工程文件名**兜底
  //（导出目录 / 图集名 / 图集页名都跟项目名走，别退化成骨架名）
  useProjectStore.getState().setProjectInfo({
    projectName: parsed.projectName || projectNameFromPath(path)
  })
  /*
   * 上次用的皮肤跟着工程文件走（`editorMeta.activeSkin`）：打开后回填给选中态，
   * 否则视口和资源面板永远退回 default —— 用户切了皮肤、重开工程就丢，缺的就是这一步。
   * 老工程 / 已被删掉或改名的皮肤（文件里留着的旧名字）一律退回默认皮肤。
   */
  const opened = parsed.skeletons[parsed.activeSkeleton]
  const restoredSkin =
    opened && opened.editorMeta.activeSkin !== 'default' && opened.skins.some((skin) => skin.name === opened.editorMeta.activeSkin)
      ? opened.editorMeta.activeSkin
      : ''
  useSelectionStore.getState().select({ skin: restoredSkin })
  await platform.recentAdd(path)
  const suffix = parsed.skeletons.length > 1 ? t('（{0} 个骨架）', parsed.skeletons.length) : ''
  /*
   * 打开工程时**强制刷新** ai/ 目录：连接 token 可能已变，随包的手册 / Skill 也可能换了新版
   * 而版本号没跟着改。工程里躺着一份过期手册是隐形的坑（AI 会照着旧做法执行），
   * 而这一刷新只写几十 KB，开一次工程做一次完全值得 —— 保存时仍走版本标记快速返回。
   */
  await exportAiCompanionFiles(projectDir, true)
  return { ok: true, message: t('已打开 {0}{1}', [baseName(path), suffix]), warnings: parsed.warnings }
}

/**
 * 最近打开的工程列表：顺手清掉文件已经不存在的死链。
 *
 * 逐条 `recentRemove` 而不是并发写：主进程最近列表是单个 JSON 文件，并发写会互相覆盖。
 */
export async function recentProjects(): Promise<string[]> {
  const platform = getPlatform()
  const paths = await platform.recentList()
  const existing: string[] = []
  for (const path of paths) {
    if (await platform.exists(path)) existing.push(path)
    else await platform.recentRemove(path)
  }
  return existing
}

/**
 * 保存工程。
 *
 * 用到的图片会一并复制到 `<工程目录>/images/`，工程文件里改存相对路径 ——
 * 整个工程文件夹可以随意搬走 / 打包，不再依赖图片原来的位置。
 * 图片复制失败不阻塞保存（工程本身照常写出，问题在提示里说明）。
 */
export async function saveProject(saveAs: boolean): Promise<IoResult> {
  const platform = getPlatform()
  const store = useProjectStore.getState()
  let path = saveAs ? null : store.projectPath
  if (!path) {
    path = await platform.pickSavePath({
      defaultPath: defaultFileName(store.projectName || store.document.armatureName),
      filters: projectFilter()
    })
  }
  if (!path) return { ok: false, message: t('已取消') }
  /*
   * 后缀统一成 `.hao2dproj`，分两步：
   * 1. 旧复合后缀 `.hao2d.proj` → 新后缀（**保存即迁移**：老工程第一次保存时自动换掉，
   *    下面写完再把旧文件删掉，工程目录里不留两份）；
   * 2. 用户手打的其它后缀 / 干脆没写 → 补上或替换（`.json` 除外，那是更早的老工程，保持原样）。
   */
  const migration = migrateLegacyProjectExtension(path)
  const legacyPath = migration.migrated ? path : null
  path = migration.path
  if (!new RegExp(`\\.(${PROJECT_EXTENSION}|json)$`, 'i').test(path)) {
    path = `${path.replace(/\.[^./\\]+$/, '')}.${PROJECT_EXTENSION}`
  }

  // 图片随工程走：先复制到 images/，工程文件里用相对路径写入
  const plan = planAssetCopies(store.document.images, dirName(path))
  const copied = await copyAssets(plan.copies, platform, platform)
  // 自己刚写进 images/ 的新副本不要被 watcher 当成「外部新增」
  await rebaseAssetFolderSnapshot(joinPath(dirName(path), ASSET_DIR))

  /*
   * 当前皮肤以**选中态**为准落盘：切皮肤是静默改（不进撤销记录），而撤销 / 重做会把文档里的
   * `editorMeta.activeSkin` 带回旧快照的值 —— 保存时统一对齐一次，保证「视口里看到的皮肤
   * = 下次打开工程时显示的皮肤」。骨架里已不存在的皮肤名（被删 / 改名）退回默认。
   */
  const currentSkin = useSelectionStore.getState().skin
  const activeSkin = store.document.skins.some((skin) => skin.name === currentSkin) ? currentSkin : ''
  // 一个项目可以有多个骨架：全部写进去；图片池只写顶层那一份（工程内相对路径）
  const skeletons = store.skeletons.map((skeleton, index) => ({
    ...skeleton,
    images: plan.images,
    editorMeta: index === store.activeSkeleton ? { ...skeleton.editorMeta, activeSkin } : skeleton.editorMeta
  }))
  await platform.writeText(path, serializeProject(skeletons, store.activeSkeleton, store.projectName))
  store.markSaved(path)
  await platform.recentAdd(path)

  /*
   * 后缀迁移的收尾：新文件已经写成功，才动手删旧文件 + 清掉最近列表里的旧路径。
   * 顺序不能反 —— 先删后写，一旦写失败用户的工程就没了。
   */
  if (legacyPath) {
    try {
      await platform.deleteFile(legacyPath)
      await platform.recentRemove(legacyPath)
    } catch (error) {
      console.warn('[hao2d] 迁移工程后缀后清理旧文件失败（新文件已保存）：', error)
    }
  }

  const total = store.document.images.length
  const parts: string[] = []
  if (copied.copied > 0) parts.push(t('{0} 张图片已复制到 {1}/', [copied.copied, ASSET_DIR]))
  // 没有复制任务：图片本来就随工程（上次已复制过，或本身就是工程内联数据）
  else if (total > 0 && copied.warnings.length === 0) parts.push(t('{0} 张图片已在工程内', total))
  let message = t('已保存到 {0}', baseName(path))
  // 后缀迁移要说一句：用户下次在文件夹里看到的文件名变了，得知道是编辑器干的
  if (legacyPath) message += t('（后缀已升级为 .{0}）', PROJECT_EXTENSION)
  if (parts.length > 0) message += t('（{0}）', parts.join(t('，')))
  if (copied.warnings.length > 0) message += t('；{0}', copied.warnings[0])
  if (copied.warnings.length > 0) console.warn('[hao2d] 图片复制告警：', copied.warnings)
  // 把 AI 接入的说明书 + 连接信息写到工程目录（免配置、免 MCP 让 AI 工具上手）
  await exportAiCompanionFiles(dirName(path))
  return { ok: true, message, warnings: copied.warnings.length > 0 ? copied.warnings : undefined }
}

export async function importSpineFlow(sourcePath?: string, forcedTarget?: ImportTarget): Promise<IoResult> {
  const platform = getPlatform()
  // 调用方（AI 命令）直接给路径时不弹对话框；同目录的 .atlas 仍需存在（下面会找）
  const picked = sourcePath ? [sourcePath] : await platform.pickFiles({
    filters: [{ name: t('Spine 骨骼 JSON'), extensions: ['json'] }],
    multi: false
  })
  if (picked.length === 0) return { ok: false, message: t('已取消') }

  const jsonPath = picked[0]
  const text = await platform.readText(jsonPath)
  if (!text) return fail(t('无法读取 {0}', baseName(jsonPath)))

  const parsedJson = parseJsonText(text)
  if (!parsedJson.ok) return fail(t('{0}：{1}', [baseName(jsonPath), parsedJson.message]))
  const json = parsedJson.json
  const format = detectSkeletonFormat(json)
  if (format !== 'spine') {
    return fail(t('不是 Spine 骨骼文件（检测到 {0}），请选择含 "skeleton" 段的 JSON', format))
  }

  const dir = dirName(jsonPath)
  const entries = await platform.listDir(dir, false)
  const atlasPath = pickSpineAtlas(jsonPath, entries.filter((entry) => !entry.isDirectory && SPINE_ATLAS_EXT_RE.test(entry.name)).map((entry) => entry.path))
  if (!atlasPath) return fail(t('同目录下没有找到 .atlas 图集文件：{0}', dir))

  const atlasText = await platform.readText(atlasPath)
  const parsed = parseSpineAtlas(atlasText)
  const pageNames = Object.keys(parsed.pageSizes)
  const { pageSizes, pageImages } = await resolvePageImages(pageNames, dir, entries)

  let result: ReturnType<typeof importSpine>
  try {
    result = importSpine({
      json: json as never,
      regions: parsed.regions,
      pageSizes,
      pageImages,
      atlasText
    })
  } catch (error) {
    return fail(t('导入失败：{0}', [describeError(error)]))
  }
  // 解析成功后再问「新建工程 / 并入当前工程」：文件不对时不必先做一次选择
  const target = forcedTarget ?? (await askImportTarget('Spine'))
  if (!target) return { ok: false, message: t('已取消导入') }
  const document = finishImport(result.asset, pageImages, pageSizes, jsonPath, target)
  // 并入时 finishImport 已经写过提示（骨架 / 图片重名改名、嵌套引用），合并而不是覆盖
  const appendedWarnings = target === 'currentProject' ? useProjectStore.getState().warnings : []
  const warnings = [...appendedWarnings, ...parsed.warnings, ...result.warnings, ...missingAtlasWarnings(pageNames, pageImages)]
  useProjectStore.getState().setWarnings(warnings)
  return {
    ok: true,
    message:
      target === 'currentProject'
        ? t('已把 Spine 骨架「{0}」并入当前工程：{1} 骨骼 / {2} 插槽 / {3} 动画', [
            document.armatureName,
            document.bones.length,
            document.slots.length,
            document.animations.length
          ])
        : t('已导入 Spine：{0} 骨骼 / {1} 插槽 / {2} 动画', [
            document.bones.length,
            document.slots.length,
            document.animations.length
          ]),
    warnings
  }
}

export async function importDragonBonesFlow(sourcePath?: string, forcedTarget?: ImportTarget): Promise<IoResult> {
  const platform = getPlatform()
  // 调用方（AI 命令）直接给路径时不弹对话框；同目录的 texture_*.json 图集仍会被自动收集
  const picked = sourcePath ? [sourcePath] : await platform.pickFiles({
    filters: [{ name: t('DragonBones 骨骼 JSON'), extensions: ['json'] }],
    multi: false
  })
  if (picked.length === 0) return { ok: false, message: t('已取消') }

  const jsonPath = picked[0]
  const text = await platform.readText(jsonPath)
  if (!text) return fail(t('无法读取 {0}', baseName(jsonPath)))

  const parsedJson = parseJsonText(text)
  if (!parsedJson.ok) return fail(t('{0}：{1}', [baseName(jsonPath), parsedJson.message]))
  const json = parsedJson.json
  const format = detectSkeletonFormat(json)
  if (format === 'dbTexture') return fail(t('这是图集文件，请选择含 "armature" 段的骨骼 JSON'))
  if (format !== 'dragonbones') return fail(t('不是 DragonBones 骨骼文件（检测到 {0}）', format))

  const dir = dirName(jsonPath)
  const entries = await platform.listDir(dir, false)
  const warnings: string[] = []
  const armatureName = (json as { name?: string }).name ?? ''
  const jsonEntries = entries.filter((entry) => !entry.isDirectory && /\.json$/i.test(entry.name))
  const collected: Array<{ atlas: DbTextureJson; priority: number }> = []
  for (const entry of jsonEntries) {
    if (entry.path === jsonPath) continue
    const content = await platform.readText(entry.path)
    if (!content) continue
    const parsed = parseJsonText(content)
    const atlas = parsed.ok ? dbTextureJsonOf(parsed.json) : null
    if (!atlas) continue
    const stem = stripExtension(entry.name)
    collected.push({
      atlas: { ...atlas, imagePath: atlas.imagePath || stem },
      priority: armatureName && stem === armatureName ? 0 : 1
    })
  }
  collected.sort((a, b) => a.priority - b.priority)
  const { pageSizes, pageImages } = await resolvePageImages(
    [...new Set(collected.map(({ atlas }) => atlas.imagePath))], dir, entries
  )
  const subTextures = collected.flatMap(({ atlas }) => parseDbTextureJson(atlas, pageSizes))
  if (subTextures.length === 0) return fail(t('同目录下没有找到图集（texture_*.json）：{0}', dir))

  // 一份 DB 骨骼 JSON 里可能有好几个 armature（父子骨架 + 被嵌套的子骨架）：
  // 全部导成工程内的骨架，嵌套 display 才按名字引用得到目标
  let project: ReturnType<typeof importDragonBoneProject>
  try {
    project = importDragonBoneProject({ json: json as never, subTextures, pageSizes, pageImages })
  } catch (error) {
    return fail(t('导入失败：{0}', [describeError(error)]))
  }
  // 解析成功后再问「新建工程 / 并入当前工程」：文件不对时不必先做一次选择
  const target = forcedTarget ?? (await askImportTarget('DragonBones'))
  if (!target) return { ok: false, message: t('已取消导入') }
  const document = finishImportProject(
    project.assets,
    pageImages,
    pageSizes,
    jsonPath,
    0,
    project.defaultAnimations,
    target
  )
  warnings.push(...project.warnings, ...missingAtlasWarnings(dbTextureNames(subTextures), pageImages))
  warnings.push(t('合并 {0} 张图集页', dbTextureNames(subTextures).length))
  // 并入时 finishImportProject 已经写过提示（删名改名、嵌套引用），合并而不是覆盖
  const appendedWarnings = target === 'currentProject' ? useProjectStore.getState().warnings : []
  useProjectStore.getState().setWarnings([...appendedWarnings, ...warnings])
  const summary =
    project.assets.length > 1
      ? t('{0} 个骨架（{1}），当前编辑「{2}」', [
          project.assets.length,
          project.names.join(t('、')),
          project.names[0]
        ])
      : t('「{0}」', document.armatureName)
  return {
    ok: true,
    message:
      target === 'currentProject'
        ? project.assets.length > 1
          ? t('已把 {0} 个 DragonBones 骨架并入当前工程（{1}），当前编辑「{2}」', [
              project.assets.length,
              project.names.join(t('、')),
              document.armatureName
            ])
          : t('已把 DragonBones 骨架「{0}」并入当前工程：{1} 骨骼 / {2} 插槽 / {3} 动画', [
              document.armatureName,
              document.bones.length,
              document.slots.length,
              document.animations.length
            ])
        : t('已导入 DragonBones：{0} / {1} 骨骼 / {2} 插槽 / {3} 动画', [
            summary,
            document.bones.length,
            document.slots.length,
            document.animations.length
          ]),
    warnings
  }
}

/**
 * 导入的资源名 → 项目名：`Rooster_Ani_ske.json` → `Rooster_Ani`（图集文件常见的 `_tex` 也去掉）。
 *
 * 只在**还没起过名**的会话里采用（默认名 + 从未保存）：导出的图集名 / 目录名 / 页名都跟项目名走，
 * 直接拿编辑器默认的 `hao2dProject` 当名字太不具体；已有名字（新建项目填的、打开的工程）绝不动。
 */
function adoptProjectNameFromImport(sourcePath: string | undefined): void {
  if (!sourcePath) return
  const store = useProjectStore.getState()
  if (store.projectPath !== null || store.projectName !== DEFAULT_PROJECT_NAME) return
  const stem = stripExtension(baseName(sourcePath)).replace(/_(ske|tex)$/i, '')
  if (stem.length > 0) store.setProjectInfo({ projectName: stem })
}

/**
 * Runtime → Authoring，并把图集页的真实路径写进图片清单。
 *
 * 导入（Spine / DragonBones、菜单与拖入两条路）都是**整份替换**文档：先把上个资源占着的
 * 图片 / 图集内存放掉，再换 —— 否则旧图集页会一直留着，且同名图集页还会被继续复用。
 */
function finishImport(
  asset: ReturnType<typeof importSpine>['asset'],
  pageImages: Record<string, string>,
  pageSizes: PageSizes,
  sourcePath?: string,
  target: ImportTarget = 'newProject'
): EditorDocument {
  return finishImportProject([asset], pageImages, pageSizes, sourcePath, 0, [], target)
}

/**
 * 多骨架导入（DragonBones 的一份 JSON 里可能有好几个 armature）。
 *
 * 图片池是**跨骨架共享**的：先把各骨架用到的图集合成一份再交给 store，
 * 否则 `setProject` 的 `shareImages` 会用「当前骨架」的池子覆盖其它骨架
 * （只被兄弟骨架引用的图会直接消失，切过去就是白块）。
 */
function finishImportProject(
  assets: Array<ReturnType<typeof importSpine>['asset']>,
  pageImages: Record<string, string>,
  pageSizes: PageSizes,
  sourcePath?: string,
  activeIndex = 0,
  /** 各骨架的默认动画名（DB 的 armature.defaultActions，空串 = 没有） */
  defaultAnimations: readonly string[] = [],
  target: ImportTarget = 'newProject'
): EditorDocument {
  // 注意：`releaseDocumentAssets` 只在「整份替换」那条路上调用 —— 往当前工程里追加骨架时，
  // 现有文档的图集还得继续用，提前释放会让当前画面变白块
  const documents = assets.map((asset, index) => {
    const document = decompileAsset(asset)
    const defaultAnimation = defaultAnimations[index] ?? ''
    if (defaultAnimation) document.editorMeta.activeAnimation = defaultAnimation
    document.images = document.images.map((image) => ({
      ...image,
      path: pageImages[image.name] ?? image.path,
      width: pageSizes[image.name]?.width ?? image.width,
      height: pageSizes[image.name]?.height ?? image.height,
      loose: false
    }))
    return document
  })

  const pool: AuthoringImage[] = []
  for (const document of documents) {
    for (const image of document.images) {
      if (!pool.some((item) => item.name === image.name)) pool.push(image)
    }
  }
  for (const document of documents) document.images = pool

  /*
   * 并入当前工程：追加成新骨架并切过去，现有骨架 / 项目名 / 保存路径都不动。
   * 图集页与现有图片池的合并在 store 的 `appendSkeletons` 里做（含重名不同文件的改名）。
   */
  if (target === 'currentProject') {
    const store = useProjectStore.getState()
    const at = store.appendSkeletons(documents)
    const added = useProjectStore.getState().skeletons[at] ?? documents[0]
    // 切骨架后的收尾与 App 的 resetForSkeletonChange 同一口径：选中项 / 皮肤 / 动画 / 视口
    const skin = added.editorMeta.activeSkin
    useSelectionStore.getState().clear()
    useSelectionStore.getState().select({ skin })
    useToolStore.getState().setPendingWeightBone(null)
    useTimelineStore.getState().setAnimation(null)
    useModeStore.getState().setMode('pose')
    const addedScene = getActiveScene()
    if (addedScene) {
      addedScene.refresh()
      addedScene.fit()
    }
    return added
  }

  releaseDocumentAssets()
  const index = Math.max(0, Math.min(documents.length - 1, activeIndex))
  if (documents.length > 1) {
    useProjectStore.getState().setProject(documents, index, null, true)
  } else {
    useProjectStore.getState().setDocument(documents[index], null, true)
  }
  // 一上来就导入、工程还没名字：用被导入文件的名字当项目名（导出产物都跟它走）
  adoptProjectNameFromImport(sourcePath)
  // 导入（整份替换骨架）后：回到 Pose（绑定）态、清空时间轴选中的动画，
  // 并把视口复位到「按内容适配」——空场景回到原点居中 + 默认缩放 100%，
  // 有内容时把包围盒居中并缩放到刚好装下。
  // 菜单与拖入两条导入路都汇聚到这里，统一处理，避免各入口行为不一致。
  useTimelineStore.getState().setAnimation(null)
  useModeStore.getState().setMode('pose')
  // 先 refresh 让新骨架的网格几何（meshResult.bounds）建好，否则 fit 读到的是旧/空包围盒，
  // 缩放会退化成默认值而非适配内容
  const scene = getActiveScene()
  if (scene) {
    scene.refresh()
    scene.fit()
  }
  return documents[index]
}

export async function importImagesFlow(paths?: readonly string[]): Promise<IoResult> {
  const platform = getPlatform()
  const picked = paths && paths.length > 0
    ? [...paths]
    : await platform.pickFiles({
        // psd 也放进可选范围：选到它转入「导入 PSD」弹窗（按图层拆图），不走碎图登记
        filters: [{ name: t('图片 / PSD'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'psd'] }],
        multi: true
      })
  if (picked.length === 0) return { ok: false, message: t('已取消') }

  // PSD 与碎图分开处理：PSD 要经弹窗勾选图层，碎图直接登记（见 parsePsdAt / openPsdDialog）
  const psdPaths = picked.filter((path) => /\.psd$/i.test(path))
  const imagePaths = picked.filter((path) => !/\.psd$/i.test(path))
  let psdNote = ''
  if (psdPaths.length > 0) {
    const parsed = await parsePsdAt(psdPaths[0])
    if (parsed.parsed) {
      openPsdDialog(parsed.parsed)
      psdNote =
        psdPaths.length > 1
          ? t('（选了 {0} 个 PSD，已打开第一个的导入窗口）', psdPaths.length)
          : t('（PSD 已打开导入窗口，勾选要导入的图层）')
    } else {
      psdNote = t('（{0}）', parsed.message)
    }
    if (imagePaths.length === 0) {
      return parsed.parsed ? { ok: true, message: t('PSD 已打开导入窗口，勾选要导入的图层') } : parsed
    }
  }

  const infos = await platform.imageInfo(imagePaths)
  const inputs = infos.length > 0
    ? infos.map((info) => ({ path: info.path, name: baseName(info.path), width: info.width, height: info.height }))
    : imagePaths.map((path) => ({ path, name: baseName(path), width: 0, height: 0 }))

  const existing = useProjectStore.getState().document.images
  const { images, warnings } = registerLooseImages(inputs, existing)
  useProjectStore.getState().update(t('导入图片'), (draft) => {
    draft.images = images.map((image) => ({
      name: image.name,
      path: image.path,
      width: image.width,
      height: image.height,
      loose: image.loose ?? true
    }))
  })
  useProjectStore.getState().setWarnings(warnings)
  const added = images.length - existing.length
  const message = added > 0 ? t('已导入 {0} 张图片', added) : t('没有新增图片（可能已存在）')
  return {
    ok: true,
    message: psdNote ? `${message}${psdNote}` : message,
    warnings
  }
}

const IMAGE_EXT_RE = /\.(png|jpg|jpeg|webp|gif|bmp)$/i

/**
 * 展开拖入的路径：**文件夹会递归取出里面的所有图片**（其余类型忽略），文件原样保留。
 *
 * Electron 下靠 platform.listDir 判断（对文件返回空列表）；浏览器内存模式也返回空列表，
 * 等价于「都不是文件夹」，行为退化成原来的按文件分派。
 */
async function expandDroppedPaths(
  platform: Platform,
  paths: readonly string[]
): Promise<{ list: string[]; folderImages: number }> {
  const list: string[] = []
  let folderImages = 0
  for (const path of paths) {
    const entries = await platform.listDir(path, true)
    if (entries.length === 0) {
      list.push(path)
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory) continue
      const isImage = IMAGE_EXT_RE.test(entry.path)
      // 文件夹里拖入的骨骼资源（json / atlas）也要带上，否则只导入了图集页图片、丢掉了骨架与动画
      if (!isImage && !/\.(json|atlas(\.txt)?)$/i.test(entry.path)) continue
      list.push(entry.path)
      if (isImage) folderImages++
    }
  }
  return { list, folderImages }
}

/** 拖入窗口的文件：按内容分派到对应导入流程（文件夹会展开成里面的图片） */
export async function importDroppedPaths(paths: readonly string[]): Promise<IoResult> {
  const platform = getPlatform()

  // 拖入 PSD：解析并打开「导入 PSD」弹窗（其余文件照常按下面的规则分派，两边互不干扰）
  const psdPath = paths.find((path) => /\.psd$/i.test(path))
  const rest = psdPath ? paths.filter((path) => path !== psdPath) : [...paths]
  let psdNote = ''
  if (psdPath) {
    const parsed = await parsePsdAt(psdPath)
    if (parsed.parsed) {
      openPsdDialog(parsed.parsed)
      psdNote = t('PSD 已打开导入窗口，勾选要导入的图层')
    } else {
      psdNote = parsed.message
    }
    if (rest.length === 0) {
      return parsed.parsed
        ? { ok: true, message: psdNote }
        : { ok: false, message: psdNote }
    }
  }

  const { list, folderImages } = await expandDroppedPaths(platform, rest)
  if (list.length === 0) {
    return {
      ok: false,
      message: psdNote
        ? psdNote
        : t('拖入的文件夹里没有可导入的图片（支持 png / jpg / webp / gif / bmp / psd）')
    }
  }

  // 拖入工程文件 = 打开工程（新后缀 + 旧复合后缀都认；`.json` 不算，下面按图集 json 处理）
  const projectExtension = `(${PROJECT_EXTENSION}|${LEGACY_PROJECT_EXTENSIONS[0]})`
  const project = list.find((p) => new RegExp(`\\.${projectExtension}$`, 'i').test(p))
  if (project) return openProjectAt(project)

  const images = list.filter((p) => IMAGE_EXT_RE.test(p))
  const jsons = list.filter((p) => /\.json$/i.test(p))
  const atlases = list.filter((p) => SPINE_ATLAS_EXT_RE.test(p))

  // 有 PSD 时把「已打开导入窗口」拼进结果提示（弹窗本身已经打开，这里只补一句说明）
  const withPsdNote = (result: IoResult): IoResult =>
    psdNote ? { ...result, message: t('{0}（{1}）', [result.message, psdNote]) } : result

  if (images.length > 0 && jsons.length === 0) {
    const result = await importImagesFlow(images)
    return withPsdNote(
      folderImages > 0
        ? { ...result, message: t('{0}（文件夹里找到 {1} 张图片）', [result.message, folderImages]) }
        : result
    )
  }

  if (jsons.length > 0) {
    // 按内容识别 JSON：拖入多个文件时顺序不固定（texture.json 可能排在骨骼 JSON 前面），
    // 损坏 / 非资产 JSON 直接跳过，不再让 JSON.parse 异常把整次拖入打断。
    const parsedJsons: Array<{ path: string; json: unknown; format: ImportFormat }> = []
    for (const path of jsons) {
      const text = await platform.readText(path)
      if (!text) continue
      const parsed = parseJsonText(text)
      if (!parsed.ok) continue
      parsedJsons.push({ path, json: parsed.json, format: detectSkeletonFormat(parsed.json) })
    }
    const spine = parsedJsons.find((item) => item.format === 'spine')
    if (spine) {
      const atlasPath = pickSpineAtlas(spine.path, atlases)
      if (atlasPath) {
        // 同时拖入了 atlas：直接用这份 atlas（json 与 atlas 可以在不同目录）
        try {
          const dir = dirName(atlasPath)
          const entries = await platform.listDir(dir, false)
          const atlasText = await platform.readText(atlasPath)
          const atlas = parseSpineAtlas(atlasText)
          const pageNames = Object.keys(atlas.pageSizes)
          const resolved = await resolvePageImages(pageNames, dir, entries, images)
          const result = importSpine({
            json: spine.json as never,
            regions: atlas.regions,
            pageSizes: resolved.pageSizes,
            pageImages: resolved.pageImages,
            atlasText
          })
          // 拖入与菜单走同一份「新建工程 / 并入当前工程」确认
          const target = await askImportTarget('Spine')
          if (!target) return { ok: false, message: t('已取消导入') }
          const document = finishImport(result.asset, resolved.pageImages, resolved.pageSizes, spine.path, target)
          const warnings = [
            ...(target === 'currentProject' ? useProjectStore.getState().warnings : []),
            ...atlas.warnings,
            ...result.warnings,
            ...missingAtlasWarnings(pageNames, resolved.pageImages)
          ]
          useProjectStore.getState().setWarnings(warnings)
          return {
            ok: true,
            message:
              target === 'currentProject'
                ? t('已把 Spine 骨架「{0}」并入当前工程：{1} 骨骼 / {2} 动画', [
                    document.armatureName,
                    document.bones.length,
                    document.animations.length
                  ])
                : t('已导入 Spine（拖入）：{0} 骨骼 / {1} 动画', [
                    document.bones.length,
                    document.animations.length
                  ]),
            warnings
          }
        } catch (error) {
          return fail(t('导入失败：{0}', [describeError(error)]))
        }
      }
      // 没同时拖入 atlas：按已知 JSON 路径导入，同目录的 .atlas 由 importSpineFlow 自动收集
      return importSpineFlow(spine.path)
    }
    // 拖入时已知骨骼 JSON 路径：直接按它导入，图集仍在同目录自动收集（不再弹文件框）
    const dragonbones = parsedJsons.find((item) => item.format === 'dragonbones')
    if (dragonbones) return importDragonBonesFlow(dragonbones.path)
  }

  const leaves = imageLeaves(list)
  if (leaves.length === 0) {
    return {
      ok: false,
      message: t('拖入的内容里没有可导入的图片（支持 png / jpg / webp / gif / bmp；文件夹会递归查找）')
    }
  }
  const loose = await importImagesFlow(leaves)
  return withPsdNote(
    folderImages > 0
      ? { ...loose, message: t('{0}（文件夹里找到 {1} 张图片）', [loose.message, folderImages]) }
      : loose
  )
}

/** 兜底：把无法识别的路径按图片尝试导入 */
function imageLeaves(paths: readonly string[]): string[] {
  return paths.filter((p) => /\.(png|jpg|jpeg|webp|gif|bmp)$/i.test(p))
}

export type { AtlasRegion }
