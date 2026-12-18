import { AnimationPlayer } from '@core/anim/player'
import { Skeleton } from '@core/model/skeleton'
import { buildRuntimeMaps } from '@core/model/asset'
import type { RuntimeAsset, RuntimeMaps } from '@core/model/asset'
import type { EditorDocument } from '@core/model/authoring'
import { compileAnimationsOnly, compileDocument } from '@core/codec/compile'
import type { CompileResult } from '@core/codec/compile'
import { hexToRgba } from '@core/util/color'
import { NestRuntime } from '@core/nesting/nestRuntime'
import type { NestResolver } from '@core/nesting/nestRuntime'
import { lastKeyTime } from './timeline/model'

export interface RuntimeBundle {
  asset: RuntimeAsset
  skeleton: Skeleton
  player: AnimationPlayer
  maps: RuntimeMaps
  /** 编译期的引用 / 结构告警（去重后展示） */
  warnings: string[]
  boneIndex: Record<string, number>
  slotIndex: Record<string, number>
  constraintIndex: Record<string, number>
  /** 编译对应的文档引用，用于判断是否需要重建 */
  sourceDocument: EditorDocument
  skinName: string
  /** 骨架嵌套运行期（工程里没有其它骨架 / 本骨架没有嵌套引用时为 null） */
  nest: NestRuntime | null
  /**
   * 参与嵌套的**其它**骨架文档（按引用链递归收集，不含当前骨架）。
   *
   * 用引用比较判断是否需要重建：子骨架被编辑时父文档对象不会变，
   * 只比 `sourceDocument` 会漏掉刷新（画面上父骨架里的子骨架停在旧姿态）。
   */
  nestSources: EditorDocument[]
}

export interface BuildRuntimeOptions {
  /** 工程内全部骨架：用于解析 `subArmature` 引用 */
  skeletons?: readonly EditorDocument[]
}

/**
 * 子骨架编译缓存：按文档引用缓存。
 *
 * 编辑时 store 只克隆被改的那份文档，未被改动的子骨架引用保持不变 → 直接命中缓存，
 * 不会「父骨架动一下就把所有子骨架重编译一遍」。
 */
const nestAssetCache = new WeakMap<EditorDocument, RuntimeAsset>()

function compileCached(doc: EditorDocument): RuntimeAsset {
  const cached = nestAssetCache.get(doc)
  if (cached) return cached
  const asset = compileDocument(doc).asset
  nestAssetCache.set(doc, asset)
  return asset
}

/** 从当前文档出发，按 `subArmature` 引用链收集参与嵌套的其它骨架（去重、有环保护） */
function collectNestSources(doc: EditorDocument, skeletons: readonly EditorDocument[]): EditorDocument[] {
  const byName = new Map(skeletons.map((item) => [item.armatureName, item]))
  const out: EditorDocument[] = []
  const seen = new Set<string>([doc.armatureName])
  let frontier: EditorDocument[] = [doc]
  while (frontier.length > 0) {
    const next: EditorDocument[] = []
    for (const item of frontier) {
      for (const skin of item.skins) {
        for (const slot of skin.slots) {
          for (const attachment of slot.attachments) {
            if (attachment.type !== 'armature') continue
            const name = attachment.subArmature
            if (!name || seen.has(name)) continue
            const target = byName.get(name)
            if (!target) continue
            seen.add(name)
            out.push(target)
            next.push(target)
          }
        }
      }
    }
    frontier = next
  }
  return out
}

/**
 * 把 Authoring 工程文档编译成可直接渲染 / 播放的运行期 bundle。
 *
 * 编译是纯函数且足够快（骨骼 / 插槽 / 关键帧量级为千），因此文档每次变化都重建；
 * 调用方用 `needsRebuild` 判断是否需要替换 bundle。
 */
export function buildRuntime(
  doc: EditorDocument,
  skinName = '',
  options: BuildRuntimeOptions = {}
): RuntimeBundle {
  const compiled: CompileResult = compileDocument(doc)
  const maps = buildRuntimeMaps(compiled.asset, skinName)
  const skeleton = new Skeleton(compiled.asset)
  skeleton.applyRuntimeMaps(maps)
  const player = new AnimationPlayer(compiled.asset, skeleton)

  const nestSources = collectNestSources(doc, options.skeletons ?? [doc])
  const byName = new Map(nestSources.map((item) => [item.armatureName, item]))
  const resolver: NestResolver = (armatureName) => {
    const target = byName.get(armatureName)
    if (!target) return null
    const asset = compileCached(target)
    // 子骨架跟随父骨架当前皮肤；子骨架没有同名皮肤时退回它自己的默认皮肤
    const skin = asset.skins.some((item) => item.name === skinName) ? skinName : ''
    return { asset, skinName: skin }
  }
  const nest = nestSources.length > 0 ? new NestRuntime(resolver, skinName) : null

  return {
    asset: compiled.asset,
    skeleton,
    player,
    maps,
    warnings: dedupe(compiled.warnings),
    boneIndex: compiled.boneIndex,
    slotIndex: compiled.slotIndex,
    constraintIndex: compiled.constraintIndex,
    sourceDocument: doc,
    skinName,
    nest,
    nestSources
  }
}

/**
 * 需要重建吗？
 *
 * 原实现比的是**文档引用**（`bundle.sourceDocument !== doc`），而任何一次编辑都会换掉
 * 文档对象（store 里 `cloneDocument` + `set`），于是每次编辑都全量重编译 + 销毁重建视图 +
 * 新建玩家 —— 拖颜色时就是一帧一遍。
 *
 * 现在比的是**值**：除了明确列出的「热更字段」（插槽颜色，见 `applyValueChanges`），
 * 其余任何差异才算结构变化。
 *
 * 为什么用**深比较**而不是手写结构签名（骨骼 / 插槽 / 附件 / 图片 / 关键帧各写一段）：
 * 签名一旦漏了字段（骨骼长度？约束参数？附件 UV？FFD 偏移？），漏掉的编辑就会
 * 「既不重建、也不热更」—— 画面上什么都不动，比卡顿难查得多。深比较的默认答案是保守的
 * （认不出来就当结构变了，重建），最多是少省一点性能，不会出错。
 *
 * 代价：一次 O(文档) 的逐字段比较（每次 `set` 一次）。相比它省掉的整套重编译 + 重建视图，
 * 这是零头；而且比 store 里那次 `structuredClone` 还便宜。
 */
export function needsRebuild(
  bundle: RuntimeBundle | null,
  doc: EditorDocument,
  skinName: string,
  skeletons?: readonly EditorDocument[]
): boolean {
  if (!bundle || bundle.skinName !== skinName) return true
  // 被引用的子骨架变了（编辑了别的骨架 / 新增或删除了引用）也要重建
  if (skeletons) {
    const sources = collectNestSources(doc, skeletons)
    if (sources.length !== bundle.nestSources.length) return true
    for (let i = 0; i < sources.length; i++) if (sources[i] !== bundle.nestSources[i]) return true
  }
  if (bundle.sourceDocument === doc) return false
  return !onlyValuesChanged(bundle.sourceDocument, doc)
}

/**
 * 文档是不是**只改了热更字段**（插槽颜色 / 动画数据）。
 *
 * 注意 `slots[i].color` 之外的插槽字段（绑定骨骼 / 层级 / 显示附件 / 可见性 / 混合模式）
 * 都会改变运行期结构，必须重建。
 *
 * `animations` 整块跳过：关键帧 / 缓动 / 时长只影响采样结果，可以按 `compileAnimationsOnly`
 * 原地换掉 `asset.animations`（见 `applyAnimationChanges`），不必重建骨架与 GPU buffer。
 * 拖关键帧时每帧都改它，走重建分支就是「拖动时画面一顿一闪」。
 *
 * 例外：「骨内 FFD」的偏移在编译时被换算成显示空间（见 `normalizeBoneSpaceFfd`），
 * 而换算所用的 bindpose 逆矩阵只留在编译过程里；热更不会重做这一步，动画里的 FFD 偏移
 * 就会停在骨内空间（网格被拉飞）。这类文档改动画仍然重建。
 */
function onlyValuesChanged(before: EditorDocument, after: EditorDocument): boolean {
  const hotAnimations = !hasBoneSpaceFfd(before) && !hasBoneSpaceFfd(after)
  // 其余顶层字段逐项比较（slots 留到最后：它要逐项跳过颜色，最贵）
  const a = before as unknown as Record<string, unknown>
  const b = after as unknown as Record<string, unknown>
  for (const key of Object.keys(a)) {
    if (key === 'slots') continue
    if (key === 'animations' && hotAnimations) continue
    if (!deepEqual(a[key], b[key])) return false
  }
  // 多出来的键也算结构变化（正常不会发生，防御一下）
  if (!Object.keys(b).every((key) => key in a)) return false
  if (before.slots.length !== after.slots.length) return false
  for (let index = 0; index < before.slots.length; index++) {
    if (!deepEqual(before.slots[index], after.slots[index], 'color')) return false
  }
  return true
}

/**
 * 文档里有没有「骨内 FFD」附件？
 *
 * 这类偏移在编译时被换成显示空间（`normalizeBoneSpaceFfd`），换算表不在 bundle 里，
 * 热更动画无法重做 —— 有它时动画编辑退回重建，保证偏移仍然正确。
 */
function hasBoneSpaceFfd(doc: EditorDocument): boolean {
  for (const skin of doc.skins) {
    for (const slot of skin.slots) {
      for (const attachment of slot.attachments) {
        if (attachment.type === 'mesh' && attachment.ffdInBoneSpace) return true
      }
    }
  }
  return false
}

/**
 * JSON 化的深比较：值 / 结构完全相同返回 true。
 *
 * `skip`：在这一层忽略这个键 —— 用于热更字段；只在一层生效（够用且不会误伤嵌套里同名的键）。
 */
function deepEqual(a: unknown, b: unknown, skip?: string): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let index = 0; index < a.length; index++) {
      if (!deepEqual(a[index], b[index])) return false
    }
    return true
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  for (const key of Object.keys(ao)) {
    if (key === skip) continue
    if (!deepEqual(ao[key], bo[key])) return false
  }
  for (const key of Object.keys(bo)) {
    if (key === skip) continue
    if (!(key in ao)) return false
  }
  return true
}

/** 只用到 4 个分量，不把一个工具函数绑到 `RGBA` 的类型来源上 */
interface Rgba4 {
  r: number
  g: number
  b: number
  a: number
}

/**
 * 把颜色写进运行期的**两处**；值没变返回 false。
 *
 * - `asset.slots[i].color`：编译产物的真值 —— `skeleton.refresh()`（Pose 工具每次鼠标移动
 *   都会调）与切换皮肤都从它取值，只写另一处会被立刻抹掉；
 * - `skeleton.slotColors[i]`：运行期正在用的那份，网格直接读它。
 *
 * 刻意**不**调 `skeleton.refresh()`：Animate 模式下它会把播放器采样出来的姿态重置回绑定姿态
 * （画面上就是「一改颜色角色跳回 setup」）。
 */
function writeSlotColor(bundle: RuntimeBundle, index: number, rgba: Rgba4): boolean {
  const assetColor = bundle.asset.slots[index]?.color
  const live = bundle.skeleton.slotColors[index]
  if (!assetColor) return false
  if (
    assetColor.r === rgba.r &&
    assetColor.g === rgba.g &&
    assetColor.b === rgba.b &&
    assetColor.a === rgba.a &&
    live &&
    live.r === rgba.r &&
    live.g === rgba.g &&
    live.b === rgba.b &&
    live.a === rgba.a
  ) {
    return false
  }
  assetColor.r = rgba.r
  assetColor.g = rgba.g
  assetColor.b = rgba.b
  assetColor.a = rgba.a
  if (live) {
    live.r = rgba.r
    live.g = rgba.g
    live.b = rgba.b
    live.a = rgba.a
  }
  return true
}

/**
 * 值热更新：把文档里「只影响渲染值」的字段写进已有的 bundle，**不重建运行期**。
 *
 * 目前只有插槽颜色（`slots[i].color`）。配合 `needsRebuild` 的判定：只改颜色时运行期原地更新，
 * 省掉「全量重编译 + 销毁重建视图 + 新建玩家」。
 *
 * **必须按名字取运行期下标**：编译时插槽会按 `zOrder` 重排（见 `toSlotData`），
 * 于是 `doc.slots[i]` 与 `asset.slots[i]` 不一定是同一个插槽。用文档下标直接写的话，
 * 层级树里拖过层序 / 导入数据层序与数组顺序不同时，颜色与透明度会被写到别的插槽上
 * （表现：改某个插槽的透明度，视口里没变化，另一个插槽反而变了）。
 * 拖动预览走的是 `applyPreviewSlotColors`（本来就按名字），两条路径口径必须一致。
 */
export function applyValueChanges(bundle: RuntimeBundle, doc: EditorDocument): void {
  for (const slot of doc.slots) {
    const index = bundle.slotIndex[slot.name]
    if (index === undefined) continue
    writeSlotColor(bundle, index, hexToRgba(slot.color))
  }
}

/**
 * 拖动预览：把 `{ 插槽名: '#RRGGBBAA' }` 写成运行期的即时颜色（不进文档 / 历史 / 面板）。
 * 返回是否有内容真的变了（调用方据此决定要不要标脏重画）。
 */
export function applyPreviewSlotColors(bundle: RuntimeBundle, colors: Record<string, string>): boolean {
  let changed = false
  for (const name of Object.keys(colors)) {
    const index = bundle.slotIndex[name]
    if (index === undefined) continue
    if (writeSlotColor(bundle, index, hexToRgba(colors[name]))) changed = true
  }
  return changed
}

function dedupe(list: readonly string[]): string[] {
  return [...new Set(list)]
}

/**
 * 动画热更新：只重编译 `doc.animations`，**不重建**骨架 / 视图 / GPU buffer。
 *
 * 给「拖关键帧」这类高频编辑用（每次 pointermove 都会换一份文档）。走完整重建的话
 * 一边拖一边销毁重建 `SkeletonView`，画面就会闪。
 *
 * 两个必须的收尾动作：
 * - `player.play` + `player.time = ...`：`AnimationPlayer.cur` 指着**旧的** `AnimData` 对象，
 *   只替换数组不重新 play，采样仍然走旧帧（表现为「拖了没反应」）；
 * - 值没变就提前返回：拖颜色等编辑也会走到这里，避免每次都重编译 + 重设播放器时间。
 *
 * 返回是否真的换了动画数据。
 */
export function applyAnimationChanges(
  bundle: RuntimeBundle,
  doc: EditorDocument,
  animationName: string | null,
  time: number
): boolean {
  if (deepEqual(bundle.sourceDocument.animations, doc.animations)) return false
  const { animations } = compileAnimationsOnly(
    doc,
    {
      boneIndex: bundle.boneIndex,
      slotIndex: bundle.slotIndex,
      constraintIndex: bundle.constraintIndex
    },
    // 约束下标以运行期那份为准（`constraintIndex` 就是按它编的），不用文档顺序重排
    bundle.asset.constraints,
    bundle.asset.slots.length
  )
  bundle.asset.animations = animations

  const player = bundle.player
  if (animationName && animations.some((anim) => anim.name === animationName)) {
    const loop = player.loop
    const paused = player.paused
    player.play(animationName, loop)
    player.time = Math.max(0, time)
    player.paused = paused
  } else if (animationName) {
    // 当前动画被删 / 改名：停播回绑定姿态（与重建分支把 animationName 置空的行为一致）
    player.stop()
  } else {
    // Pose 态没人推进播放器，动画里的约束轨道变了要重新求解一次
    player.refresh()
  }
  return true
}

/**
 * 动画的可编辑范围（秒）＝ 时长与最后一个关键帧的较大者。
 *
 * 这是「时间轴能擦洗到哪 / 播放头能放到哪」的上限，用于往后继续加帧；
 * **不是播放长度** —— 播放到哪算完由 AnimationPlayer 按最后一个关键帧算。
 */
export function animationDuration(doc: EditorDocument, name: string | null): number {
  if (!name) return 1
  const found = doc.animations.find((a) => a.name === name)
  if (!found) return 1
  const stored = found.duration > 0 ? found.duration : 1
  return Math.max(stored, lastKeyTime(found))
}
