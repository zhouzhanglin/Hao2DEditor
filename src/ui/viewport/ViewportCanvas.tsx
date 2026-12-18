import { useEffect, useRef, useState } from 'react'
import { Bone } from 'lucide-react'
import ContextMenu from '@ui/widgets/ContextMenu'
import { slotLayerMenuItems } from '@ui/widgets/slotLayerMenuItems'
import { EditorScene } from '@editor/scene'
import { TextureStore, destroyTexture } from '@render/material'
import { ImageAlphaCache } from '@render/imageAlpha'
import { imageSources } from '@render/imageSourceRegistry'
import { getPlatform, dirName } from '@editor/platform'
import { useProjectStore } from '@editor/store/projectStore'
import { useSelectionStore } from '@editor/store/selectionStore'
import { useToolStore } from '@editor/store/toolStore'
import { useModeStore } from '@editor/store/modeStore'
import { useTimelineStore } from '@editor/store/timelineStore'
import { playheadTime, usePlayheadStore } from '@editor/store/playheadStore'
import { publishPerf } from '@editor/store/perfStore'
import { usePreviewStore } from '@editor/store/previewStore'
import { renderQualityProfile, useSettingsStore } from '@editor/store/settingsStore'
import {
  baseBrushMode,
  brushModeFor,
  isDragging,
  maskDraftCancel,
  maskDraftClose,
  meshSubtoolCancel,
  meshSubtoolHover,
  runAutoWeightsForBones,
  slotLocked,
  toolPointerDown,
  toolPointerMove,
  toolPointerUp,
  weightTargetBoneFor
} from '@editor/tools/authoringTools'
import { meshSubtoolCursor } from './MeshSubtoolBar'
import type { ToolHost } from '@editor/tools/authoringTools'
import { BRUSH_MODE_COLORS } from '@core/weightPalette'
import type { BrushMode } from '@editor/commands/authoringCommands'
import {
  addArmatureDisplay,
  addWeightBone,
  createRegionFromImage,
  insertMeshVertex,
  PPU,
  resolveAttachment,
  uniqueName,
  weightBonesOf
} from '@editor/commands/authoringCommands'
import { checkNestDrop } from '@core/nesting/nest'
import { createAuthoringSlot } from '@core/model/authoring'
import { getActiveTreeDrag, hasImageDrag, hasTreeDrag, readImageDrag } from '@ui/widgets/dragDrop'
import { gridDropLayout } from '@ui/viewport/dropLayout'
import type { AuthoringImage, EditorDocument } from '@core/model/authoring'
import { rootBoneName } from '@core/model/authoring'
import { stageFilePath } from '@editor/services/projectAssets'
import { ImageSource, Texture } from 'pixi.js'
import { loadImageElement } from '@render/imageLoader'
import { t } from '@i18n'

/**
 * 权重刷的鼠标光标：**形状本身就是提示** —— 加号=增加、减号=减少、圆点=覆盖（直接替换）。
 *
 * 用内联 SVG 画成 data URI：颜色与视口里的「刷子半径圈」同源（见 BRUSH_MODE_COLORS），
 * 热点固定在中心；末尾的 crosshair 是不支持图片光标时的兜底。
 * 为什么非要换光标：默认的十字看不出这一下是在加还是在减 —— 那是最容易刷反的地方。
 */
function brushCursor(mode: BrushMode): string {
  const color = BRUSH_MODE_COLORS[mode].replace('#', '%23')
  const glyph =
    mode === 'add'
      ? "<path d='M12 5v14M5 12h14'/>"
      : mode === 'subtract'
        ? "<path d='M5 12h14'/>"
        : mode === 'grow'
          ? // 生长：向上的箭头（只往已受影响的顶点上加）
            "<path d='M12 19V6M7 11l5-5 5 5'/>"
          : mode === 'smooth'
            ? // 平滑：两道波浪（朝邻居平均）
              "<path d='M4 10c2.5-3 5-3 7.5 0s5 3 7.5 0M4 15c2.5-3 5-3 7.5 0s5 3 7.5 0'/>"
            : `<circle cx='12' cy='12' r='4.5' fill='${color}' stroke='none'/>`
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none'` +
    ` stroke='${color}' stroke-width='2.4' stroke-linecap='round'>` +
    `<circle cx='12' cy='12' r='9' stroke='%23000000' stroke-opacity='0.5' stroke-width='1'/>` +
    `${glyph}</svg>`
  return `url("data:image/svg+xml;utf8,${svg}") 12 12, crosshair`
}

export interface ViewportCanvasProps {
  onSceneReady: (scene: EditorScene) => void
  onStatus: (text: string) => void
}

/**
 * 框选这一次拖动锁定的对象类型。
 *
 * 一次拖动只框一种：显示 / 骨骼 / 约束的对象集合与整批操作语义都不同，
 * 混在一个框里选出来之后「拖动它们」到底动谁就说不清了。
 */
type BoxSelectMode = 'display' | 'bone' | 'constraint'

/**
 * 把「渲染质量」档位落到视口：分辨率交给 `Scene`，帧率上限写进 timing 供渲染循环读取。
 * 这里读 store 而不是收参数，是为了初始化完成 / 重挂载 / 设置变更三条路径共用同一份口径。
 */
function applyRenderQuality(scene: EditorScene | null, timing: { minFrameMs: number }): void {
  const profile = renderQualityProfile(useSettingsStore.getState().renderQuality)
  timing.minFrameMs = profile.maxFps === null ? 0 : 1000 / profile.maxFps - 0.5
  scene?.setRenderResolution(profile.maxDevicePixelRatio)
}

/** pixi 画布挂载：创建 EditorScene，订阅 store 投喂状态，处理平移 / 缩放 / 拾取 */
export default function ViewportCanvas({ onSceneReady, onStatus }: ViewportCanvasProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const sceneRef = useRef<EditorScene | null>(null)
  const texturesRef = useRef<TextureStore | null>(null)
  /** 渲染质量档位对应的帧间隔；设置一改就更新，渲染循环只读它 */
  const renderTimingRef = useRef({ minFrameMs: 0 })
  /** 绑定骨骼状态下跟着鼠标走的提示图标（用 ref 直接改位置，避免每次移动都触发重渲染） */
  const bindIconRef = useRef<HTMLDivElement | null>(null)
  const pendingWeightBone = useToolStore((s) => s.pendingWeightBone)
  /**
   * 视口右键菜单（Pose / Animate 下右键 slot / display）：
   * pose = 打开时是否 Pose 态（决定菜单里有没有「删除插槽」），打开后不再跟随模式变化。
   */
  const [slotMenu, setSlotMenu] = useState<{ x: number; y: number; slot: string; pose: boolean } | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const textures = new TextureStore()
    texturesRef.current = textures
    const scene = new EditorScene({ host, textures })
    sceneRef.current = scene
    let disposed = false

    void scene.init().then(() => {
      if (disposed) return
      // 初始化完成后按存档里的档位再落一次（scene.init 用的是默认值，此时才真正可用）
      applyRenderQuality(scene, renderTimingRef.current)
      onSceneReady(scene)
      scene.fit()
    })

    const resize = (): void => {
      scene.viewport.resize(host.clientWidth, host.clientHeight)
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(host)

    let raf = 0
    let timer = 0
    let last = performance.now()
    /** 上一帧是否在播放：用于在「播放 → 停止」的那一帧把最终时间落回主 store */
    let playing = false
    /* 帧统计窗口（见 perfStore）：每 500ms 汇总发布一次 */
    let perfWindowStart = last
    let perfFrames = 0
    let perfFrameSum = 0
    let perfJsSum = 0
    let perfWorst = 0
    /**
     * 渲染循环。
     *
     * 下一帧的 rAF **必须**排在 try/catch 之外：`scene.update` 里任何一处抛异常
     * （渲染 / 采样 / 覆盖层）都会让整个循环停摆 —— 表现为「画面定格、拖拽缩放全无反应，
     * 但面板还能用」，而且 rAF 回调里的异常不会弹提示，只看控制台很容易漏掉。
     * 这里把单帧错误隔离开：跳过这一帧、打出堆栈，循环继续跑。
     */
    const loop = (now: number): void => {
      const elapsed = now - last
      /*
       * 「省电」档的帧率上限：跳过这一帧但**不重置 last**，下一次的 dt 才会把跳过的时间
       * 累进去，动画速度不随帧率改变。perf 统计也只算真正执行的帧。
       */
      if (elapsed + 0.5 < renderTimingRef.current.minFrameMs) {
        schedule()
        return
      }
      const frameMs = elapsed
      const dt = Math.min(0.1, frameMs / 1000)
      last = now
      const startedAt = performance.now()
      try {
        scene.update(dt)
        // 首次拿到有效几何后自动适配视野（拖图会提前置 autoFitDone，见 onImageDrop）
        if (!scene.autoFitDone) {
          const bounds = scene.meshResult?.bounds
          if (bounds && bounds.maxX - bounds.minX > 1e-4 && bounds.maxY - bounds.minY > 1e-4) {
            scene.autoFitDone = true
            scene.fit()
          }
        }
        const timeline = useTimelineStore.getState()
        const isPlaying = Boolean(scene.currentAnimation) && timeline.playing
        const time = scene.runtime?.player.time ?? 0
        /*
         * 非循环播完：播放器把自己停了（scene 内的 playing 被置 false），但主 store 仍是
         * "播放中" —— 播放按钮停在暂停图标、状态栏读数也一直不恢复。这里同步回主 store。
         * 只在这一帧写一次（写完后条件不再成立），不进每帧热路径。
         *
         * **先把时间落回主 store，再复位播放标志**：复位会立刻触发视口的 push
         * （`setViewState({ time, playing: false })`），若此时 `timeline.time` 还是播放前的
         * 旧值（多半是 0），`setViewState` 会把播放器 seek 回去 —— 播完停在最后一帧，
         * 画面却跳回开头。
         */
        if (timeline.playing && scene.currentAnimation && !scene.state.playing) {
          useTimelineStore.getState().setTime(time)
          useTimelineStore.getState().setPlaying(false)
        }
        if (isPlaying) {
          // 播放推进：只写**播放头时钟**（高频通道），不写 timelineStore。
          // 写主 store 会通知整棵 UI 树重渲染（实测单帧净成本 ~100ms，帧率 44 → 8fps），
          // 而这一帧里的动画求值 + 蒙皮重建 + 绘制只占 1.3ms。播放头 / 标尺 / 状态栏读数
          // 是订阅高频通道自己更新的，不需要主 store 参与。
          usePlayheadStore.getState().setTime(time)
        } else if (playing) {
          // 暂停 / 播完：把最终时间落回主 store，让时间轴、层级树与世界状态对齐
          useTimelineStore.getState().setTime(time)
        }
        playing = isPlaying
      } catch (error) {
        console.error('[hao2d] 视口渲染循环出错（已跳过该帧，视口不会卡死）', error)
      }

      /*
       * 帧统计：窗口内的平均帧间隔 / 平均主线程耗时 / 最差一帧。
       * 首帧（frameMs 为 0）与「窗口失焦后回来」（rAF 被暂停，frameMs 上千毫秒）不计入，
       * 否则最差帧会被一次切窗口顶到天上，读数就没意义了。
       */
      if (frameMs > 0 && frameMs < 1000) {
        perfFrames++
        perfFrameSum += frameMs
        perfJsSum += performance.now() - startedAt
        if (frameMs > perfWorst) perfWorst = frameMs
      }
      if (now - perfWindowStart >= 500) {
        const elapsed = now - perfWindowStart
        publishPerf({
          fps: perfFrames > 0 ? (perfFrames * 1000) / elapsed : 0,
          frameMs: perfFrames > 0 ? perfFrameSum / perfFrames : 0,
          jsMs: perfFrames > 0 ? perfJsSum / perfFrames : 0,
          worstMs: perfWorst
        })
        perfWindowStart = now
        perfFrames = 0
        perfFrameSum = 0
        perfJsSum = 0
        perfWorst = 0
      }

      schedule()
    }

    /**
     * 下一帧的调度器：可见时走 rAF，**不可见时改用 setTimeout**。
     *
     * 窗口最小化 / 被完全遮挡时，Chromium 会停掉 rAF（主进程的 `backgroundThrottling: false`
     * 管不到「完全不可见」这一档）。停了就意味着：播放时钟不走、画面定格在绑定姿态，
     * 后台截图 / AI 预览只能拍到一张静止图。这里在 hidden 态用 16ms 定时器接着驱动，
     * 配合主进程关闭节流，后台也能照常推进动画。
     */
    const schedule = (): void => {
      if (disposed) return
      if (document.visibilityState === 'hidden') {
        // 后台定时器同样尊重「省电」档的上限（默认 16ms ≈ 62.5fps，省电档 ~16.7ms）
        const minFrameMs = renderTimingRef.current.minFrameMs
        timer = window.setTimeout(() => loop(performance.now()), minFrameMs > 0 ? Math.max(16, minFrameMs) : 16)
        return
      }
      raf = requestAnimationFrame(loop)
    }

    schedule()

    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      window.clearTimeout(timer)
      observer.disconnect()
      scene.destroy()
      textures.clear()
      scene.imageAlpha.clear()
      // 记账一起清掉：否则重新挂载时会以为贴图还在，跳过加载
      imageSources.clear()
      sceneRef.current = null
    }
  }, [onSceneReady, onStatus])

  // 文档 → 场景
  useEffect(() => {
    /**
     * 上一次同步过的文档 / 皮肤。
     *
     * 主 store 是**无选择器**订阅：任何 `set`（改面板偏好、切选中项、改工具设置…）都会跑到这里。
     * 不做守卫的话每次都白跑一遍 `setDocument` + `loadTextures`（贴图逐张查表）。文档没变就早退。
     */
    let syncedDocument: EditorDocument | null = null
    let syncedSkin: string | null = null
    const sync = (): void => {
      const scene = sceneRef.current
      if (!scene) return
      const { document } = useProjectStore.getState()
      const selection = useSelectionStore.getState()
      // `scene.runtime` 兜一层：视口重挂载后运行期是空的，即便文档没换也必须重新灌进去
      if (document === syncedDocument && selection.skin === syncedSkin && scene.runtime) return
      syncedDocument = document
      syncedSkin = selection.skin
      // 骨骼样式也在这里补一次：视口重挂载会新建场景（样式回到默认），
      // 而设置可能早于它改完 —— 这里保证新场景拿到的就是当前设置
      scene.setBoneStyle(useSettingsStore.getState().boneStyle)
      scene.setDocument(document, selection.skin)
      void loadTextures(texturesRef.current, document, scene.imageAlpha)
    }
    sync()
    const unsubscribe = useProjectStore.subscribe(sync)
    const unsubscribeSelection = useSelectionStore.subscribe((state, prev) => {
      if (state.skin !== prev.skin) sync()
    })
    return () => {
      unsubscribe()
      unsubscribeSelection()
    }
  }, [])

  /**
   * 全局设置（骨骼样式 / 渲染质量）→ 场景。
   *
   * 与预览通道同一个套路：设置写在 settings store（高频、不进工程），
   * 视口订阅它即时生效；不经过主 store，改动不会顺带触发文档同步那一套。
   */
  useEffect(() => {
    const apply = (): void => {
      const settings = useSettingsStore.getState()
      sceneRef.current?.setBoneStyle(settings.boneStyle)
      applyRenderQuality(sceneRef.current, renderTimingRef.current)
    }
    apply()
    return useSettingsStore.subscribe(apply)
  }, [])

  /**
   * 拖动预览 → 场景（**不进主 store**）。
   *
   * 拖颜色 / 拖滑杆时值只写这条高频通道：文档不动 ⇒ 不深拷贝、不重建运行期、不刷面板，
   * 只有这里按帧把颜色热写进运行期。松手时调用方提交一次文档（一条撤销记录）并清空预览。
   */
  useEffect(() => {
    const apply = (): void => {
      const scene = sceneRef.current
      if (!scene) return
      scene.setPreviewSlotColors(usePreviewStore.getState().slotColors)
    }
    apply()
    return usePreviewStore.subscribe(apply)
  }, [])

  // 遮罩工具：Enter 闭合 / Esc 取消（只在焦点不在输入框时接管）
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (useToolStore.getState().tool !== 'mask') return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (event.key !== 'Escape' && event.key !== 'Enter') return
      const host = buildHost()
      if (!host) return
      if (event.key === 'Escape') {
        maskDraftCancel(host)
      } else {
        maskDraftClose(host)
      }
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // 选中 / 工具 / 时间轴 → 场景
  useEffect(() => {
    const push = (): void => {
      const scene = sceneRef.current
      if (!scene) return
      const selection = useSelectionStore.getState()
      const tools = useToolStore.getState()
      const timeline = useTimelineStore.getState()
      const mode = useModeStore.getState().mode
      /*
       * 选中的附件只解析**一次**，给「操作器」与「权重骨骼高亮」共用。
       *
       * 解析走 resolveAttachment：先按当前皮肤找，找不到跨皮肤兜底。皮肤是用户切出来的，
       * 选中的附件可能在别的皮肤里；早先写的是「按当前皮肤找、找不到退回 skins[0]」，
       * 于是「当前皮肤里没有这个附件」时兜底不生效 —— 操作器与权重骨骼高亮一起失效
       *（实测：皮肤切到 goblingirl 后再选 default 里的 spear，weightBones 变成空数组）。
       */
      const selectedAttachmentData =
        selection.slot && selection.attachment
          ? resolveAttachment(
              useProjectStore.getState().document,
              selection.slot,
              selection.attachment,
              selection.skin
            )
          : null

      // 选中附件的操作器（仅 Pose 态 + 选择工具）：中心 = 附件 position，轴 = 附件旋转叠加骨骼
      let selectedAttachment: {
        boneIndex: number
        position: { x: number; y: number }
        rotation: number
      } | null = null
      // 操作器仍要求 kind 是 attachment：否则「选了骨骼」时会在旧附件上冒出一个点不动的假手柄
      if (
        tools.tool === 'select' &&
        mode === 'pose' &&
        selection.kind === 'attachment' &&
        selectedAttachmentData &&
        scene.runtime
      ) {
        const doc = useProjectStore.getState().document
        const slot = doc.slots.find((item) => item.name === selection.slot)
        const boneIndex = slot ? (scene.runtime.boneIndex[slot.bone] ?? -1) : -1
        if (slot && boneIndex >= 0) {
          selectedAttachment = {
            boneIndex,
            position: { ...selectedAttachmentData.position },
            rotation: selectedAttachmentData.rotation
          }
        }
      }
      /*
       * 斜切的目标骨：选中 display 时用它所在的骨骼。
       * 斜切掰的是骨骼的两条局部轴，附件没有斜切通道；不这么做的话，选中图片后切到斜切
       * 画面上什么都不出现，看起来像工具消失了（见 Scene.shearBoneName）。
       */
      const shearBone =
        selection.kind === 'attachment' && selection.slot
          ? (useProjectStore.getState().document.slots.find((item) => item.name === selection.slot)?.bone ?? '')
          : ''
      // 选中网格所绑定的骨骼：叠加层用高亮色画出来（权重骨骼列表里有哪几根就画哪几根）
      let weightBones: string[] = []
      if (selectedAttachmentData?.type === 'mesh') weightBones = weightBonesOf(selectedAttachmentData)
      /*
       * 网格线框 / 顶点画在哪个插槽上（场景按它决定**整个网格层**的显隐，见 Scene.drawOverlays
       * 的 `showMesh`；空串 = 不画）。
       *
       * - **权重工具**：只看 `slot`、不看 `kind`。「先选网格、再去点骨骼或刷顶点」是常态，
       *   那时 kind 已是 bone，但 slot 仍指向要刷的网格 —— 按 kind 卡死会让权重着色与顶点一起消失。
       * - **选择 / Pose 工具**：必须连 `kind` 一起看。这两个工具没有「骨骼 + 网格」的组合语义，
       *   而 `selectBone` 出于权重刷的需要**不会**清掉 `slot` / `attachment`，
       *   于是选了骨骼之后，上一个 display 的线框与四个顶点会一直留着
       *   —— 用户看到的「选了骨骼，图片的框还在」就是它。
       *   同一个顾虑在操作器（`selectedAttachment`）与轮廓（`selectedDisplay`）上都是按 kind 卡的，
       *   只有这里漏了。
       */
      const focusMeshSlot =
        selection.slot &&
        (tools.tool === 'weight' ||
          ((tools.tool === 'select' || tools.tool === 'pose') && selection.kind === 'attachment'))
          ? selection.slot
          : ''
      scene.setViewState({
        overlay: tools.overlay,
        // 「可见」与「可选」是两套开关：拾取规则 = 可见 && 可选（见 Scene.canPick）
        selectable: tools.selectable,
        gizmo: tools.gizmo,
        // 本地 / 世界空间：视口据此决定小坐标轴的朝向与拖动的换算方向
        gizmoSpace: tools.gizmoSpace,
        // 绘制类工具激活时操作器不可用，直接不画（否则是点不动的假手柄）；
        // Pose 工具要拖骨骼改绑定姿态（蒙皮随之变形），所以和选择工具一样给操作器
        showGizmo: tools.tool === 'select' || tools.tool === 'pose',
        selectedBone: selection.kind === 'bone' ? selection.bone : '',
        // 多选：整批高亮（操作器仍只画在主选中那根上）
        selectedBones: selection.kind === 'bone' ? selection.bones : [],
        // 权重着色（饼图）跟着工具走：顶部「权重」开关已移除
        weightTool: tools.tool === 'weight',
        // 遮罩控制点的大小：只有遮罩工具激活时才画成可拖动的大手柄
        maskTool: tools.tool === 'mask',
        weightBones,
        /*
         * 权重刷 / 直接拖动的目标骨骼：选了顶点之后 `kind` 变成 attachment、`selectedBones` 变空，
         * 但这根骨骼仍是「正在调权重的那根」—— 单独给一条通道画高亮，否则用户看不出在改谁。
         */
        weightTargetBone: weightTargetBoneFor(tools.tool, selection),
        selectedVertices: selection.vertices,
        selectedAttachment,
        shearBone,
        // 选中 display 的轮廓：与操作器不同，**任何模式 / 工具下都给**（动画态也要看得出选的是谁）
        selectedDisplay:
          selection.kind === 'attachment' && selection.slot && selection.attachment
            ? { slot: selection.slot, attachment: selection.attachment }
            : null,
        // 多选：框选 / Shift 加选到的每一条都描轮廓（操作器仍只画主选中）
        selectedDisplays: selection.kind === 'attachment' ? selection.attachments : [],
        /*
         * 悬停轮廓平时由 pointermove 直接写（频率远高于帧率，不该走 React 状态）。
         * 这里只做一件事：**切到不能点选 display 的工具时清掉** —— 否则会留下一圈卡住的悬停预览。
         * 选择与 Pose 工具都能点选 / 框选附件，悬停轮廓原样带过去（同一个值，不会多余重绘）。
         */
        hoveredDisplay:
          tools.tool === 'select' || tools.tool === 'pose' ? (scene.state.hoveredDisplay ?? null) : null,
        playing: mode === 'animate' && timeline.playing,
        speed: timeline.speed,
        loop: timeline.loop,
        /*
         * 播放中必须推**高频通道**的当前时间：`timeline.time` 在播放期间是冻结的旧值，
         * 推它会让 `setViewState` 把播放器 seek 回那一刻 —— 表现就是「播放中点一下层级树 /
         * 改个开关，画面跳回起点」。判据用**场景自己的**播状态：点暂停的那一次 push 里
         * store 的 playing 已经先变成 false 了，这时更要拿真实位置，否则同样会跳。
         */
        time: scene.state.playing ? playheadTime() : timeline.time,
        onionSkin: mode === 'animate' && timeline.onionSkin,
        /*
         * 网格工具**正在编辑谁**：只决定「线框 / 顶点画在哪个插槽上、顶点拾取抓谁」
         * （见 Scene.editingSlotIndex）。**不隐藏其它 display** —— 网格工具下角色照常
         * 完整显示，与选择 / Pose 工具一致（那两个工具用 focusMeshSlot 表达同一件事）。
         */
        editMeshSlot: tools.tool === 'ffd' && selection.kind === 'attachment' ? selection.slot : '',
        /*
         * 「自己绘制边界」的目标附件：视口据此把旧网格线框 / 顶点 / 选中轮廓全藏起来，
         * 改成画图片的 region 框（见 Scene.drawOverlays）。只在「Pose 态 + 网格工具 + 该子工具
         * + 选中的是网格」时给值 —— 其它情况（换了子工具、没选中网格）显示照旧，
         * 于是「退出绘制边界就恢复显示 Mesh 和顶点」是自动的，不用谁去还原。
         */
        boundaryTarget:
          tools.tool === 'ffd' &&
          mode === 'pose' &&
          tools.meshSubtool === 'boundary' &&
          selection.kind === 'attachment' &&
          Boolean(selection.slot) &&
          Boolean(selection.attachment) &&
          selectedAttachmentData?.type === 'mesh'
            ? { slot: selection.slot, attachment: selection.attachment }
            : null,
        // 取值规则与理由见上面 focusMeshSlot 的注释
        focusMeshSlot,
        // 舞台参考图：背景层，仅编辑器显示，不参与导出
        stage: useProjectStore.getState().document.editorMeta.stage
      })
    }
    push()
    const unsubscribers = [
      // projectStore 也要推：附件操作器的位置来自文档（拖动附件时 updateSilent 只改文档，
      // 不推的话 selectedAttachment 停在按下时的旧位置，小坐标轴不会跟着附件走）
      useProjectStore.subscribe(push),
      useSelectionStore.subscribe(push),
      useToolStore.subscribe(push),
      useTimelineStore.subscribe(push),
      useModeStore.subscribe(push)
    ]
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
    }
  }, [])

  // 舞台参考图贴图：舞台文件（或工程路径）变化时（重新）加载，喂给场景；移除时清掉
  useEffect(() => {
    let cancelled = false
    let lastKey = ''
    const load = async (): Promise<void> => {
      const state = useProjectStore.getState()
      const stage = state.document.editorMeta.stage
      const projectPath = state.projectPath
      const scene = sceneRef.current
      if (!stage || !projectPath || !scene) {
        scene?.setStageTexture(null)
        return
      }
      const absPath = stageFilePath(dirName(projectPath), stage.file)
      if (absPath === lastKey) return
      lastKey = absPath
      try {
        const url = await getPlatform().imageUrl(absPath)
        if (!url || cancelled) return
        const image = await loadImageElement(url)
        if (cancelled) return
        const texture = new Texture({
          source: new ImageSource({ resource: image, alphaMode: 'premultiply-alpha-on-upload' })
        })
        if (cancelled) {
          destroyTexture(texture)
          return
        }
        scene.setStageTexture(texture)
      } catch (error) {
        console.error('[视口] 加载舞台参考图失败：', error)
        if (!cancelled) scene.setStageTexture(null)
      }
    }
    void load()
    const unsubscribe = useProjectStore.subscribe(() => void load())
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  // 动画切换
  useEffect(() => {
    const apply = (): void => {
      const scene = sceneRef.current
      if (!scene) return
      const timeline = useTimelineStore.getState()
      if (scene.currentAnimation !== timeline.currentAnimation) {
        scene.setAnimation(timeline.currentAnimation)
      }
    }
    apply()
    return useTimelineStore.subscribe((state, prev) => {
      if (state.currentAnimation !== prev.currentAnimation) apply()
    })
  }, [])

  const pointer = useRef<{
    panning: boolean
    lastX: number
    lastY: number
    /** Alt+点击的**待定插点**：松手时没拖动过才真的插入（拖了就转成平移，见 onPointerMove） */
    insert: { clientX: number; clientY: number; rect: DOMRect } | null
    /**
     * 权重刷的**待定选骨骼**：按下时点在骨骼上（且没压着顶点）就记下来，
     * 松手时仍未拖动 → 把它设为刷的目标骨骼。这样「点击选骨骼」与「拖动刷权重」
     * 互不打架（工具按下必接管，不先记一笔的话骨骼怎么都点不中）。
     */
    boneClick: { bone: string; clientX: number; clientY: number } | null
    /**
     * 选择 / Pose 工具在**空白处**按下时记的一笔：拖动超过阈值就变成「框选 display」，
     * 没拖动则仍是一次点击（松手清空选择）。世界坐标按下时就算好，拖动中只更新另一个角。
     */
    box: {
      clientX: number
      clientY: number
      startWorld: { x: number; y: number }
      /** Shift / Cmd / Ctrl 按下：框到的并进现有选择 */
      additive: boolean
      /** 已经拖过阈值（false = 还可能是单击） */
      dragging: boolean
      /**
       * 这一次拖动**只框哪一类**：按下时按当前选中决定（选着 display 就只框 display……）；
       * 什么都没选时为 `null`，由「先框到什么」在拖动中定下来，之后整次拖动不再变。
       */
      mode: BoxSelectMode | null
    } | null
  }>({
    panning: false,
    lastX: 0,
    lastY: 0,
    insert: null,
    boneClick: null,
    box: null
  })

  /** 每次事件都从 store 现取状态，避免拖拽过程中持有过期快照 */
  const buildHost = (): ToolHost | null => {
    const scene = sceneRef.current
    if (!scene) return null
    return {
      scene,
      selection: useSelectionStore.getState(),
      tools: useToolStore.getState(),
      mode: useModeStore.getState().mode,
      time: useTimelineStore.getState().time,
      status: onStatus
    }
  }

  const toWorld = (
    event: React.PointerEvent<HTMLDivElement> | React.MouseEvent<HTMLDivElement>
  ): { x: number; y: number } | null => {
    const scene = sceneRef.current
    if (!scene) return null
    const rect = event.currentTarget.getBoundingClientRect()
    return scene.viewport.screenToWorld(event.clientX - rect.left, event.clientY - rect.top)
  }

  /**
   * 网格 / FFD 工具 + 选中附件，才谈得上插顶点。
   *
   * **Animate 态直接返回 false 且不提示**：插点改的是绑定网格拓扑，动画态根本不该有这条捷径
   *（拖顶点写的是 FFD 帧）。这里若提示一句，双击会先报「请切到 Pose」再落到「已适配视野」，
   * 看起来就像「快捷键没停用、还顺手把视野重置了」。
   */
  const canInsertMeshVertex = (): boolean => {
    const selection = useSelectionStore.getState()
    if (useToolStore.getState().tool !== 'ffd' || selection.kind !== 'attachment') return false
    return useModeStore.getState().mode === 'pose'
  }

  /** 在指定屏幕位置插一个顶点（UV 与蒙皮权重按所在三角形插值）；返回是否插入成功 */
  const insertMeshVertexAt = (clientX: number, clientY: number, rect: DOMRect): boolean => {
    const scene = sceneRef.current
    const selection = useSelectionStore.getState()
    if (!scene || selection.kind !== 'attachment') return false
    const world = scene.viewport.screenToWorld(clientX - rect.left, clientY - rect.top)
    const local = scene.worldToAttachmentLocal(selection.slot, selection.attachment, world.x, world.y)
    if (!local) {
      onStatus(t('插入位置不在附件上'))
      return false
    }
    let created: number | null = null
    useProjectStore.getState().update(t('插入网格顶点'), (draft) => {
      created = insertMeshVertex(draft, selection.slot, selection.attachment, local as { x: number; y: number })
    })
    const index = created as number | null
    if (index === null) {
      onStatus(t('该位置不在网格内部：点在网格覆盖的区域内才能插入顶点'))
      return false
    }
    useSelectionStore.getState().selectVertices([index])
    onStatus(t('已插入顶点 #{0}（UV 与权重按位置插值，落在网格线上时会把那条边一分为二）', index))
    return true
  }

  /**
   * 网格顶点插入的「一次性」入口（双击用）：工具 / 模式不对时返回 false，让调用方走别的逻辑。
   * Alt+点击不走这里 —— 它先记待定插点、松手才插（见 onPointerDown / releasePointer）。
   */
  const tryInsertMeshVertex = (clientX: number, clientY: number, rect: DOMRect): boolean => {
    if (!canInsertMeshVertex()) return false
    return insertMeshVertexAt(clientX, clientY, rect)
  }

  /**
   * 鼠标「已经不在视口上」时的一次性清理：跟随图标藏起来，悬停轮廓 / 刷子圈 / 网格悬停收掉。
   * onPointerLeave 用它；弹层上的事件也用它（见 isOwnEvent）。
   */
  const resetPointerPreview = (): void => {
    // 跟随图标藏起来（下次进来随手一动，它又回到鼠标旁边）
    if (bindIconRef.current) bindIconRef.current.style.visibility = 'hidden'
    // 悬停轮廓也要清掉：鼠标已经不在视口里了，留着会像「卡住的选中态」
    const scene = sceneRef.current
    if (scene?.state.hoveredDisplay) {
      scene.setViewState({ hoveredDisplay: null })
      scene.markDirty()
    }
    // 刷子半径圈同理：它是跟着鼠标走的光标，鼠标出去了就该收起来
    if (scene?.state.brushRing) scene.setViewState({ brushRing: null })
    // 网格子工具的悬停 / 橡皮筋末端也是跟鼠标走的，出去一并清掉
    if (scene) {
      const path = scene.state.pendingMeshPath
      if (scene.state.hoveredVertex >= 0 || path?.cursor) {
        scene.setViewState({ hoveredVertex: -1, pendingMeshPath: path ? { ...path, cursor: null } : null })
      }
    }
    pointer.current.boneClick = null
  }

  /**
   * 这个指针事件是不是**真的发生在视口里**。
   *
   * 右键菜单和拾色器都 portal 到 body，但**仍然是 ViewportCanvas 的 React 子树**：
   * React 的事件按 **React 树**（不是 DOM 树）冒泡，所以弹层里拖一下会一路冒到宿主的
   * onPointerMove / onPointerDown 上 —— 表现就是「穿透」：调颜色时视口跟着悬停骨骼、
   * 点选、甚至起拖，滚轮缩放、双击适配视野、右键还会弹插槽菜单。
   *
   * 判据：事件目标落在宿主的 DOM 子树里才算视口自己的事件（portal 的内容挂在 body 下，不在其中）。
   * 不属于视口时顺手清掉悬停预览 —— 鼠标已经不在视口上了，与 onPointerLeave 同一口径。
   */
  const isOwnEvent = (event: { target: EventTarget | null }): boolean => {
    if (event.target instanceof Node && hostRef.current?.contains(event.target) === true) return true
    resetPointerPreview()
    return false
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!isOwnEvent(event)) return
    const scene = sceneRef.current
    if (!scene) return

    // 「绑定骨骼」状态（检查器点「添加绑定骨骼」进入）：
    // - 左键点骨骼 → 加进列表，**状态保持**，可以连着点几根
    // - 右键 / 再点按钮 / Esc → 结束绑定状态
    // 此状态下不响应平移与普通拾取，免得"想点第二根骨骼"却把视口拖走了
    const pending = useToolStore.getState().pendingWeightBone
    if (pending) {
      if (event.button === 2) {
        event.preventDefault()
        useToolStore.getState().setPendingWeightBone(null)
        onStatus(t('已结束绑定骨骼'))
        return
      }
      // 中键仍然平移视口：绑骨骼时经常要挪一下视角，去找被网格 / 其它骨骼挡住的骨骼
      if (event.button === 1) {
        pointer.current = {
          panning: true,
          lastX: event.clientX,
          lastY: event.clientY,
          insert: null,
          boneClick: null,
          box: null
        }
        event.currentTarget.setPointerCapture(event.pointerId)
        return
      }
      if (event.button !== 0) return
      const target = toWorld(event)
      if (!target) return
      const hitBone = scene.pickBoneAt(target.x, target.y)
      if (!hitBone || !scene.runtime) {
        onStatus(t('请点在骨骼上（可连续点选多根；右键或再点按钮结束绑定）'))
        return
      }
      const boneName = scene.runtime.asset.bones[hitBone.boneIndex]?.name ?? ''
      /*
       * Spine：**第一次**给网格绑骨骼时会自动算一遍权重（之后手调的结果不会被覆盖）。
       * 判据是「这块网格还一个权重都没有」—— 老工程可能没有显式骨骼列表，但权重能推断出列表。
       */
      const skin = useSelectionStore.getState().skin
      const before = resolveAttachment(useProjectStore.getState().document, pending.slot, pending.attachment, skin)
      const untouched = !before || !before.vertices.some((vertex) => vertex.weights.length > 0)
      let added = false
      useProjectStore.getState().update(t('绑定权重骨骼'), (draft) => {
        added = addWeightBone(draft, pending.slot, pending.attachment, boneName)
      })
      scene.setDocument(useProjectStore.getState().document, useSelectionStore.getState().skin)
      scene.refresh()
      let autoWeighted = 0
      if (added && untouched) {
        const attachment = resolveAttachment(
          useProjectStore.getState().document,
          pending.slot,
          pending.attachment,
          skin
        )
        const host = buildHost()
        if (attachment && attachment.type === 'mesh' && host) {
          autoWeighted = runAutoWeightsForBones(
            host,
            pending.slot,
            pending.attachment,
            weightBonesOf(attachment),
            2,
            false
          ).touched
        }
      }
      onStatus(
        added
          ? autoWeighted > 0
            ? t('已绑定「{0}」并自动算好 {1} 个顶点的权重；可继续点选其它骨骼', [boneName, autoWeighted])
            : t('已绑定「{0}」；可继续点选其它骨骼，完成后右键或再点按钮结束', boneName)
          : t('「{0}」已在列表里；继续点选，或右键结束绑定', boneName)
      )
      return
    }

    // 遮罩工具：右键 = 闭合当前多边形（点数不足时由它自己提示）
    if (event.button === 2 && useToolStore.getState().tool === 'mask') {
      event.preventDefault()
      const host = buildHost()
      if (host) maskDraftClose(host)
      return
    }

    /*
     * 网格子工具（左下角图标条）：右键 = 收尾并回到「编辑顶点」。
     * 「自己绘制边界」正画到一半的话，右键先按规则把最后一个点连回起点闭合（见 meshSubtoolCancel）。
     */
    const meshTools = useToolStore.getState()
    if (event.button === 2 && meshTools.tool === 'ffd' && meshTools.meshSubtool !== 'edit') {
      event.preventDefault()
      const meshHost = buildHost()
      // 正在画边界：右键 = 收尾闭合，成功与否它自己报（那条提示比这句笼统的更具体）
      const boundaryDraw = meshTools.meshSubtool === 'boundary' && Boolean(meshHost?.scene.state.pendingMeshPath)
      if (meshHost) meshSubtoolCancel(meshHost)
      if (!boundaryDraw) onStatus(t('网格工具：已回到「编辑顶点」'))
      meshTools.setMeshSubtool('edit')
      return
    }

    /*
     * 右键 = 上下文菜单（见 onContextMenu）。工具一律**不接管**右键按下：
     * 否则 Pose 态右键点附件会像左键一样开始拖拽，松手才弹菜单 —— 假交互。
     * （绑骨骼 / 网格子工具的右键语义在上面各自的分支里处理，轮不到这里。）
     */
    if (event.button === 2) return

    // Alt+点击 = 插入顶点。这里只**记下待定插点**（不在这里判工具 / 选中：松手时才决定
    // 是插点还是解释为什么不插），真正插入放到松手时 —— 期间没拖动过才算「点击」，
    // 所以 Alt 拖动依旧是平移，不会一按下去就多出一个顶点。
    //
    // 权重刷除外：那里 Alt = 减少权重（见 brushModeFor），必须落到工具手里，否则刷不了。
    if (
      event.altKey &&
      useModeStore.getState().mode === 'pose' &&
      useToolStore.getState().tool !== 'weight' &&
      useToolStore.getState().tool !== 'mask'
    ) {
      pointer.current = {
        panning: false,
        lastX: event.clientX,
        lastY: event.clientY,
        insert: {
          clientX: event.clientX,
          clientY: event.clientY,
          rect: event.currentTarget.getBoundingClientRect()
        },
        boneClick: null,
        box: null
      }
      event.currentTarget.setPointerCapture(event.pointerId)
      event.preventDefault()
      return
    }
    // 平移视口只认中键。右键不再参与平移（绑定骨骼状态下它是「结束绑定」，
    // 平时则什么都不做），避免右键误拖把视口挪走。
    if (event.button === 1) {
      pointer.current = {
        panning: true,
        lastX: event.clientX,
        lastY: event.clientY,
        insert: null,
        boneClick: null,
        box: null
      }
      event.currentTarget.setPointerCapture(event.pointerId)
      return
    }
    const world = toWorld(event)
    if (!world) return

    /*
     * 权重刷：按下时「点在骨骼上、且没压着顶点」就记一笔待定选骨骼 ——
     * 松手时若没拖动过，就把它设成刷的目标骨骼（见 releasePointer）。
     *
     * 为什么要记在 pointer 上：工具是「按下必接管」的（要开始刷），
     * 由它自己判骨骼会把「在网格上起笔」也吃掉。分开判就不会互相干扰：
     * 点击 = 选骨骼，拖动 = 刷权重。
     */
    const weightTools = useToolStore.getState()
    if (
      weightTools.tool === 'weight' &&
      // 框选子工具下拖动是在拉框，不是刷：别把「点骨骼换目标」也挂上
      weightTools.weightSubtool !== 'box' &&
      !scene.pickVertexAt(world.x, world.y)
    ) {
      const hitBone = scene.pickBoneAt(world.x, world.y)
      const name = hitBone && scene.runtime ? (scene.runtime.asset.bones[hitBone.boneIndex]?.name ?? '') : ''
      pointer.current.boneClick = name ? { bone: name, clientX: event.clientX, clientY: event.clientY } : null
    }

    /*
     * Shift / Cmd / Ctrl + 点骨骼 = 加选 / 减选，与层级树同一套规则。
     *
     * 这一步必须排在工具**前面**：选择 / Pose 工具点中骨骼就会开始拖拽并 return true，
     * 根本走不到下面的点选分支 —— 只在那儿判修饰键，视口里就永远只是单选。
     * Alt 不参与（视口里它是插顶点 / 权重工具里是「减少」），权重刷与绑骨骼工具也不参与。
     */
    const multiSelect = event.shiftKey || event.metaKey || event.ctrlKey
    const activeTool = useToolStore.getState().tool
    if (
      multiSelect &&
      !event.altKey &&
      scene.runtime &&
      (activeTool === 'select' || activeTool === 'pose')
    ) {
      const hitBone = scene.pickBoneAt(world.x, world.y)
      const name = hitBone ? (scene.runtime.asset.bones[hitBone.boneIndex]?.name ?? '') : ''
      if (name) {
        useSelectionStore.getState().toggleBone(name)
        const after = useSelectionStore.getState()
        onStatus(
          after.bones.length > 0
            ? t('已选中 {0} 根骨骼（主选中「{1}」；Shift / Cmd 点击可加选 / 减选）', [
                after.bones.length,
                after.bone
              ])
            : t('已取消骨骼选择')
        )
        return
      }
      /*
       * 骨骼没命中：点在 display 上就加选 / 减选它。
       * 这里必须排在工具前面 —— 工具点附件会直接 `selectAttachment` 并开始拖拽，
       * 走不到这条分支，Shift 就永远只是「替换」。
       */
      const display = scene.pickAttachmentAt(world.x, world.y)
      if (display) {
        if (slotLocked(display.slot)) {
          onStatus(t('插槽「{0}」已锁定：在层级树里解锁后才能选中', [display.slot]))
          return
        }
        useSelectionStore.getState().toggleAttachment(display.slot, display.attachment)
        const after = useSelectionStore.getState()
        onStatus(
          after.attachments.length > 0
            ? t('已选中 {0} 个附件（主选中「{1}」；Shift / Cmd 点击可加选 / 减选）', [
                after.attachments.length,
                after.attachment
              ])
            : t('已取消附件选择')
        )
        return
      }
    }

    const host = buildHost()
    if (host && toolPointerDown(host, { world, shift: event.shiftKey, ctrl: event.ctrlKey, alt: event.altKey })) {
      event.currentTarget.setPointerCapture(event.pointerId)
      return
    }

    const hit = scene.pickBoneAt(world.x, world.y)
    const selection = useSelectionStore.getState()
    if (hit && scene.runtime) {
      const name = scene.runtime.asset.bones[hit.boneIndex]?.name ?? ''
      const tools = useToolStore.getState()
      // 顶点工具 / 权重刷下，骨骼体上若压着顶点就优先选顶点（这两类工具就是在编顶点）
      if (tools.tool === 'ffd' || tools.tool === 'weight') {
        const vertex = scene.pickVertexAt(world.x, world.y)
        if (vertex) {
          selection.selectVertices([vertex.vertexIndex])
          onStatus(
            t('顶点 #{0}（{1} 个顶点）', [vertex.vertexIndex, scene.meshResult?.vertexCount ?? 0])
          )
          return
        }
      }
      selection.selectBone(name)
      onStatus(t('选中骨骼「{0}」（骨骼体=旋转 / 原点圈=移动 / 末端方块=缩放）', name))
    } else {
      // 物理约束标记：没有目标点，标记就在被约束骨骼的原点上 —— 点圆环外侧 / 右侧弹簧即选中该约束
      const physics = scene.pickPhysicsConstraintAt(world.x, world.y)
      if (physics) {
        useSelectionStore.getState().selectConstraint(physics.name)
        onStatus(
          t('选中物理约束「{0}」：惯性 / 强度 / 阻尼等在检查器「约束」页与视口参数条里编辑', [
            physics.name
          ])
        )
        return
      }
      /*
       * 选择 / Pose 工具点空白：**先不急着清空选择** —— 这一下可能是「拖框选 display」的起手。
       * 记一笔起点并捕获指针，松手时按「有没有拖动」决定：没拖 = 清空（原语义），
       * 拖过 4px = 框选。只有这两个工具这么做，其它工具（网格 / 权重 / 遮罩）的空白拖动
       * 各自有语义（框选顶点 / 刷权重 / 画多边形），不能抢。
       */
      const activeTool = useToolStore.getState().tool
      if (activeTool === 'select' || activeTool === 'pose') {
        /*
         * 一次拖动只框一种类型，按**当前选中**决定：
         * - 选着 display → 只框 display（骨骼 / 约束排除）；
         * - 选着骨骼 → 只框骨骼（**哪怕骨骼层关着、框不到，也不改类型**）；
         * - 选着约束 → 只框约束；
         * - 什么都没选 → 交给拖动过程：先框到什么就框哪一类（见 onPointerMove）。
         *
         * 这样「框选」不会在同一个框里混着选三种东西，导致下一步的整批操作语义不明。
         * 锁定类型当前不可见 / 不可选时，不悄悄换类型，而是在提示里说明「本次框选不会命中」。
         */
        const current = useSelectionStore.getState()
        const mode: BoxSelectMode | null =
          current.kind === 'attachment' && current.attachments.length > 0
            ? 'display'
            : current.kind === 'bone' && current.bones.length > 0
              ? 'bone'
              : current.kind === 'constraint' && current.constraint
                ? 'constraint'
                : null
        pointer.current.box = {
          clientX: event.clientX,
          clientY: event.clientY,
          startWorld: { ...world },
          additive: multiSelect,
          dragging: false,
          mode
        }
        event.currentTarget.setPointerCapture(event.pointerId)
        return
      }
      selection.clear()
      onStatus(t('已取消选择'))
    }
  }

  /** 绑定骨骼状态的跟随图标：贴在鼠标右下方（直接写 style，不走 state，免得每次移动都重渲染） */
  const moveBindIcon = (event: React.PointerEvent<HTMLDivElement>): void => {
    const icon = bindIconRef.current
    if (!icon) return
    const rect = event.currentTarget.getBoundingClientRect()
    icon.style.left = `${event.clientX - rect.left + 12}px`
    icon.style.top = `${event.clientY - rect.top + 12}px`
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!isOwnEvent(event)) return
    if (bindIconRef.current) moveBindIcon(event)
    const scene = sceneRef.current
    if (!scene) return
    const p = pointer.current
    // 待定插点：一旦拖动超过阈值，说明用户其实想平移 → 转成平移（这次就不再插点）。
    // 阈值给到 6px：真实鼠标 / 触控板的「点击」常带几像素抖动，阈值太小会把点击误判成拖动
    //（表现就是「点了没反应」）
    if (p.insert && Math.hypot(event.clientX - p.insert.clientX, event.clientY - p.insert.clientY) > 6) {
      p.insert = null
      p.panning = true
    }
    if (p.panning) {
      scene.viewport.pan(event.clientX - p.lastX, event.clientY - p.lastY)
      p.lastX = event.clientX
      p.lastY = event.clientY
      scene.markDirty()
      return
    }
    const world = toWorld(event)
    if (!world) return

    /*
     * display 框选：先过 4px 阈值再拉框 —— 阈值内仍是「点击」，松手会按点击处理（清空选择），
     * 这样「点空白取消选择」的老手感不会被几像素抖动变成一次空框选。
     */
    const box = p.box
    if (box) {
      if (!box.dragging && Math.hypot(event.clientX - box.clientX, event.clientY - box.clientY) <= 4) return
      const rect = {
        minX: Math.min(box.startWorld.x, world.x),
        minY: Math.min(box.startWorld.y, world.y),
        maxX: Math.max(box.startWorld.x, world.x),
        maxY: Math.max(box.startWorld.y, world.y)
      }
      if (!box.dragging) {
        box.dragging = true
        // 拉框时换十字光标，并收掉悬停预览（那一圈会跟着鼠标跑，和选框叠在一起看不清）
        if (event.currentTarget.style.cursor !== 'crosshair') event.currentTarget.style.cursor = 'crosshair'
        scene.setViewState({ hoveredDisplay: null })
        const hint =
          box.mode === 'bone'
            ? t('框选骨骼：拖出矩形，松手选中框内的骨骼')
            : box.mode === 'constraint'
              ? t('框选约束：拖出矩形，松手选中框内的约束')
              : box.mode === 'display'
                ? t('框选 display：拖出矩形，松手选中框内的附件')
                : t('框选：先框到什么就框哪一类（骨骼 / 约束 / display）')
        /*
         * 锁定类型当前不可见 / 不可选时**不改类型**（按用户定的规则），但要说明原因 ——
         * 否则「拖了半天一个都没选中」会像功能坏了。
         */
        const blockedHint =
          box.mode !== null && !scene.canPick(box.mode) ? t('（这一类当前不可见或不可选，本次框选不会命中）') : ''
        onStatus(
          box.additive
            ? t('{0}（{1}）', [hint + blockedHint, t('Shift：加进当前选择')])
            : hint + blockedHint
        )
      }
      /*
       * 边拉框边算「这一框会选中谁」：不松手也能看到命中项的高亮。
       * 只算本次锁定的那一类；还没定类型时按**点选优先级**（骨骼 > 约束 > 图片）取第一个非空的，
       * 定下后整次拖动不再变 —— 同一个框里混选三种对象，下一步的整批操作没法解释。
       */
      let mode = box.mode
      let bones: string[] = []
      let constraints: string[] = []
      let displays: Array<{ slot: string; attachment: string }> = []
      const collect = (): void => {
        bones = mode === null || mode === 'bone' ? scene.pickBonesInRect(rect.minX, rect.minY, rect.maxX, rect.maxY) : []
        constraints =
          mode === 'constraint' || (mode === null && bones.length === 0)
            ? scene.pickConstraintsInRect(rect.minX, rect.minY, rect.maxX, rect.maxY)
            : []
        displays =
          mode === 'display' || (mode === null && bones.length === 0 && constraints.length === 0)
            ? scene
                .pickAttachmentsInRect(rect.minX, rect.minY, rect.maxX, rect.maxY)
                .filter((item) => !slotLocked(item.slot))
            : []
      }
      collect()
      if (mode === null) {
        if (bones.length > 0) mode = 'bone'
        else if (constraints.length > 0) mode = 'constraint'
        else if (displays.length > 0) mode = 'display'
        // 定下类型后按该类重算一遍，别把「试探」阶段别的类型的命中留在预览里
        if (mode !== null) {
          box.mode = mode
          collect()
        }
      }
      // display 加选时把已选中的并进来（松手后就是同一批）
      const displayPreview = mode === 'display' && box.additive ? [...useSelectionStore.getState().attachments] : []
      if (mode === 'display') {
        for (const hit of displays) {
          if (!displayPreview.some((item) => item.slot === hit.slot && item.attachment === hit.attachment)) {
            displayPreview.push(hit)
          }
        }
      }
      scene.setViewState({
        displayBox: { x0: box.startWorld.x, y0: box.startWorld.y, x1: world.x, y1: world.y },
        boxPreview: displayPreview,
        boxPreviewBones: mode === 'bone' ? bones : []
      })
      scene.markDirty()
      return
    }

    // 遮罩工具：画草稿时橡皮筋跟着鼠标；没有草稿也给十字光标
    if (useToolStore.getState().tool === 'mask') {
      const maskDraft = scene.state.pendingMaskPath
      if (maskDraft) {
        scene.setViewState({ pendingMaskPath: { ...maskDraft, cursor: { ...world } } })
        scene.markDirty()
        if (event.currentTarget.style.cursor !== 'crosshair') event.currentTarget.style.cursor = 'crosshair'
        return
      }
      if (event.currentTarget.style.cursor !== 'crosshair') event.currentTarget.style.cursor = 'crosshair'
    }

    /*
     * 权重刷：光标与「刷子半径圈」都跟着**模式**走 —— Alt=减少（红）、Shift=覆盖（蓝）、
     * 默认增加（绿）。圈画在场景里、用的是世界半径（与真正落笔同一个值），所见即所得；
     * 悬在骨骼上时给 pointer 光标并收起圈，提示「点一下就把这根设成刷的目标骨骼」。
     */
    if (useToolStore.getState().tool === 'weight') {
      const tools = useToolStore.getState()
      /*
       * 子工具「框选顶点」：**不画刷子圈、也不刷权重** —— 光标换十字，拖动只更新框选矩形
       * （矩形由 toolPointerMove 的 vertex-box 分支维护，松手才结算选中集合）。
       */
      if (tools.weightSubtool === 'box') {
        if (event.currentTarget.style.cursor !== 'crosshair') event.currentTarget.style.cursor = 'crosshair'
        if (scene.state.brushRing) scene.setViewState({ brushRing: null })
        if (isDragging()) {
          const host = buildHost()
          if (host) toolPointerMove(host, { world, shift: event.shiftKey, ctrl: event.ctrlKey, alt: event.altKey })
        }
        return
      }
      /*
       * 子工具「直接拖动」：**不画刷子圈、也不换刷子光标** —— 这里拖是上下调权重，
       * 给上下箭头光标（ns-resize）才对得上手感；圈会让人以为点下去是在刷。
       * 悬在骨骼上仍是 pointer（点一下换目标骨骼）。
       */
      if (tools.weightSubtool === 'direct') {
        const overBone = !scene.pickVertexAt(world.x, world.y) && scene.pickBoneAt(world.x, world.y) !== null
        const cursor = overBone ? 'pointer' : 'ns-resize'
        if (event.currentTarget.style.cursor !== cursor) event.currentTarget.style.cursor = cursor
        if (scene.state.brushRing) scene.setViewState({ brushRing: null })
        if (isDragging()) {
          const host = buildHost()
          if (host) toolPointerMove(host, { world, shift: event.shiftKey, ctrl: event.ctrlKey, alt: event.altKey })
        }
        return
      }
      const mode = brushModeFor(
        { alt: event.altKey, shift: event.shiftKey, ctrl: event.ctrlKey },
        baseBrushMode(tools.brush.mode)
      )
      const overBone =
        !scene.pickVertexAt(world.x, world.y) && scene.pickBoneAt(world.x, world.y) !== null
      const cursor = overBone ? 'pointer' : brushCursor(mode)
      if (event.currentTarget.style.cursor !== cursor) event.currentTarget.style.cursor = cursor
      scene.setViewState({
        brushRing: overBone
          ? null
          : {
              x: world.x,
              y: world.y,
              radius: tools.brush.size / 100,
              mode,
              feather: tools.brush.feather / 100
            }
      })
      // 拖动超过阈值就不再算「点击」：这一次是刷权重，不是选骨骼（阈值同插点：6px）
      const click = pointer.current.boneClick
      if (click && Math.hypot(event.clientX - click.clientX, event.clientY - click.clientY) > 6) {
        pointer.current.boneClick = null
      }
      if (isDragging()) {
        const host = buildHost()
        if (host) toolPointerMove(host, { world, shift: event.shiftKey, ctrl: event.ctrlKey, alt: event.altKey })
      }
      return
    }
    if (scene.state.brushRing) scene.setViewState({ brushRing: null })

    if (isDragging()) {
      const host = buildHost()
      if (host) toolPointerMove(host, { world, shift: event.shiftKey, ctrl: event.ctrlKey, alt: event.altKey })
      return
    }

    /*
     * 网格子工具（视口左下角图标条，只在 Pose 态的网格工具下出现）：
     * - 光标换成本子工具带徽标的指针 —— 不看光标也知道这下点下去是加点还是删点；
     * - 悬停预览交回子工具：画边界时橡皮筋跟着鼠标走，删点 / 布线时高亮鼠标底下的顶点。
     * 「编辑顶点」是默认态：不换光标、也不吃掉后面的骨骼 / 操作器光标逻辑。
     */
    const meshTools = useToolStore.getState()
    if (meshTools.tool === 'ffd' && useModeStore.getState().mode === 'pose') {
      if (meshTools.meshSubtool !== 'edit') {
        const cursor = meshSubtoolCursor(meshTools.meshSubtool)
        if (event.currentTarget.style.cursor !== cursor) event.currentTarget.style.cursor = cursor
        // 选择工具留下的悬停轮廓（下面的悬停预览逻辑被跳过了）顺手清掉：子工具接管了鼠标，那圈高亮会误导
        if (scene.state.hoveredDisplay) {
          scene.setViewState({ hoveredDisplay: null })
          scene.markDirty()
        }
        const meshHost = buildHost()
        if (meshHost) meshSubtoolHover(meshHost, world)
        return
      }
      // 回到默认态：清掉上一次留下的徽标光标（React 只在值变化时写 style，得手动还原）
      if (event.currentTarget.style.cursor) event.currentTarget.style.cursor = ''
    }
    const hit = scene.pickBoneHandleAt(world.x, world.y)
    const name = hit && scene.runtime ? (scene.runtime.asset.bones[hit.boneIndex]?.name ?? '') : ''
    if (scene.state.hoveredBone !== name) scene.setViewState({ hoveredBone: name })

    /*
     * 悬停预览：把「鼠标底下的 display」也标出来，点下去之前就知道会选中谁。
     *
     * 两个约束：
     * ① 只在**能点选 display** 的工具下算 —— 选择 / 姿态工具都能点选与框选附件，
     *    其它工具点下去干的是别的事（刷权重 / 插顶点），提示会误导；
     * ② 只在**变化时**写状态 —— pointermove 的频率远高于帧率，每次都写会白重绘。
     *
     * 骨骼手柄不再挡这件事：手柄压在图片上是常态（关节圈、IK 把手几乎都叠在贴图上），
     * 但只要鼠标确实位于某张 display 上，就该把它的轮廓画出来；点下去会选中骨骼由光标
     * 与右键菜单表达（它们仍走 `overBoneUi`），不靠「不画轮廓」来暗示。
     */
    const overBoneUi =
      hit !== null ||
      scene.pickConstraintTargetAt(world.x, world.y) !== null ||
      scene.pickPhysicsConstraintAt(world.x, world.y) !== null
    const tool = useToolStore.getState().tool
    const picked = tool === 'select' || tool === 'pose' ? scene.pickAttachmentAt(world.x, world.y) : null
    // 锁定的插槽不参与悬停高亮 —— 与「视口里点不中」保持一致，不然会看着能选却选不上
    const hovered = picked && slotLocked(picked.slot) ? null : picked
    const previous = scene.state.hoveredDisplay ?? null
    const sameHover =
      previous === null
        ? hovered === null
        : hovered !== null && previous.slot === hovered.slot && previous.attachment === hovered.attachment
    if (!sameHover) {
      scene.setViewState({ hoveredDisplay: hovered })
      scene.markDirty()
    }

    // 按住 Alt（**Pose 态**的网格 / FFD 工具 + 已选网格附件）：光标变「复制」——提示这里点一下会插顶点。
    // Animate 态没有插点这回事（改的是 FFD 帧），不给这个光标暗示。
    if (
      event.altKey &&
      useModeStore.getState().mode === 'pose' &&
      useToolStore.getState().tool === 'ffd' &&
      useSelectionStore.getState().kind === 'attachment'
    ) {
      if (event.currentTarget.style.cursor !== 'copy') event.currentTarget.style.cursor = 'copy'
      return
    }

    // 光标：斜切包围盒 > 小坐标轴 > 原点圈（移动）> 骨骼体（旋转）> 约束准星
    const mode = useToolStore.getState().gizmo
    const shearEdge = mode === 'shear' ? scene.pickShearEdgeAt(world.x, world.y) : null
    const part = mode === 'shear' ? null : scene.pickGizmoAt(world.x, world.y)
    // 约束准星悬停：骨骼层关掉时 hoveredBone 高亮看不见，光标给 pointer 提示「准星能点」。
    // `overBoneUi` 上面已经算过（悬停预览要用），这里不再重复拾取一次
    const overConstraint = overBoneUi && !hit
    const cursor = shearEdge
      ? shearEdge === 'top' || shearEdge === 'bottom'
        ? 'ew-resize'
        : 'ns-resize'
      : part
      ? mode === 'move'
        ? 'move'
        : mode === 'rotate'
          ? 'grab'
          : part === 'center'
            ? 'col-resize'
            : part === 'y'
              ? 'ns-resize'
              : 'ew-resize'
      : hit?.zone === 'origin'
        ? 'move'
        : hit
          ? // 落在骨骼本体上时按当前变换模式给光标（本体也能拖）
            mode === 'move'
            ? 'move'
            : mode === 'rotate'
              ? 'grab'
              : mode === 'scale'
                ? 'nwse-resize'
                : 'crosshair'
          : overConstraint
            ? 'pointer'
            : 'default'
    if (event.currentTarget.style.cursor !== cursor) event.currentTarget.style.cursor = cursor
  }

  const releasePointer = (event: React.PointerEvent<HTMLDivElement>): void => {
    /*
     * 这里**刻意不查 isOwnEvent**：松手必须收尾（清 pointer.current、结束工具拖拽）。
     * 它做的事都由「视口里的按下」触发（那些按下已经被 isOwnEvent 挡掉了），
     * 弹层上的松手进来也是空跑；挡掉反而可能把待定插点 / 拖拽状态留在半路。
     */
    const pending = pointer.current.insert
    pointer.current.panning = false
    pointer.current.insert = null
    // 松手时仍挂着待定插点 = 这是一次「Alt+点击」（期间没拖动过）。
    // 逐项检查并**明确说明为什么没插**：静默失败最让人困惑（看起来就像功能坏了）
    if (pending) {
      const selection = useSelectionStore.getState()
      const tool = useToolStore.getState().tool
      if (tool !== 'ffd') {
        onStatus(t('Alt+点击插入顶点：先切到网格工具（Pose 按 M / Animate 按 D）'))
      } else if (selection.kind !== 'attachment') {
        onStatus(t('Alt+点击插入顶点：先在层级树里选中要编辑的网格附件'))
      } else if (useModeStore.getState().mode !== 'pose') {
        onStatus(t('插入顶点改的是绑定网格：请切到 Pose 状态'))
      } else {
        insertMeshVertexAt(pending.clientX, pending.clientY, pending.rect)
      }
    }
    /*
     * display 框选：松手结算。
     * - 没拖过阈值 = 一次普通点击空白 → 按老语义清空选择；
     * - 拖过阈值 = 框选，命中按「世界包围盒与矩形相交」算（见 Scene.pickAttachmentsInRect），
     *   Shift 拖框把命中项并进现有选择；锁定插槽跳过并说明。
     */
    const box = pointer.current.box
    pointer.current.box = null
    if (box) {
      const scene = sceneRef.current
      // 指针被系统取消（触摸被抢 / 窗口失焦）：只收掉选框与预览，不改选择
      if (event.type === 'pointercancel') {
        scene?.setViewState({ displayBox: null, boxPreview: [], boxPreviewBones: [] })
        scene?.markDirty()
      } else if (!box.dragging) {
        useSelectionStore.getState().clear()
        onStatus(t('已取消选择'))
      } else if (scene) {
        const bounds = event.currentTarget.getBoundingClientRect()
        const end = scene.viewport.screenToWorld(event.clientX - bounds.left, event.clientY - bounds.top)
        const minX = Math.min(box.startWorld.x, end.x)
        const minY = Math.min(box.startWorld.y, end.y)
        const maxX = Math.max(box.startWorld.x, end.x)
        const maxY = Math.max(box.startWorld.y, end.y)
        // 选框和实时预览一起收掉：接下来由选中集合自己画高亮
        scene.setViewState({ displayBox: null, boxPreview: [], boxPreviewBones: [] })
        // 拉框期间换成了十字光标，松手恢复（下一次 pointermove 也会按悬停重新设一遍）
        if (event.currentTarget.style.cursor !== 'default') event.currentTarget.style.cursor = 'default'
        const selection = useSelectionStore.getState()
        if (box.mode === 'bone') {
          const hits = scene.pickBonesInRect(minX, minY, maxX, maxY)
          selection.selectBones(box.additive ? [...selection.bones, ...hits] : hits)
          const total = useSelectionStore.getState().bones.length
          onStatus(
            hits.length > 0
              ? t('框选到 {0} 根骨骼（共选中 {1} 根）', [hits.length, total])
              : t('框选：矩形里没有骨骼')
          )
        } else if (box.mode === 'constraint') {
          const hits = scene.pickConstraintsInRect(minX, minY, maxX, maxY)
          selection.selectConstraints(box.additive ? [...selection.constraints, ...hits] : hits)
          const total = useSelectionStore.getState().constraints.length
          onStatus(
            hits.length > 0
              ? t('框选到 {0} 个约束（共选中 {1} 个）', [hits.length, total])
              : t('框选：矩形里没有约束')
          )
        } else if (box.mode === 'display') {
          const hits = scene.pickAttachmentsInRect(minX, minY, maxX, maxY)
          const locked = hits.filter((item) => slotLocked(item.slot))
          const usable = hits.filter((item) => !slotLocked(item.slot))
          selection.selectAttachments(box.additive ? [...selection.attachments, ...usable] : usable)
          const total = useSelectionStore.getState().attachments.length
          onStatus(
            usable.length > 0
              ? t('框选到 {0} 个附件（共选中 {1} 个）', [usable.length, total])
              : locked.length > 0
                ? t('框选：框到的 {0} 个附件所在插槽已锁定，未选中', locked.length)
                : t('框选：矩形里没有附件')
          )
        } else {
          // 整次拖动什么都没框到：按「点空白」处理
          selection.clear()
          onStatus(t('已取消选择'))
        }
        scene.markDirty()
      }
    }
    const host = buildHost()
    if (isDragging() && host) toolPointerUp(host)
    /*
     * 权重刷：这一下没拖动过（待定选骨骼还在）、且按下时确实点在骨骼上 →
     * 把它设成刷的目标骨骼。工具本身仍拿不到骨骼就没法刷（状态栏会提示去层级树选），
     * 所以这一步是权重刷「在视口里选骨骼」的唯一入口。
     */
    const boneClick = pointer.current.boneClick
    pointer.current.boneClick = null
    if (boneClick && useToolStore.getState().tool === 'weight') {
      useSelectionStore.getState().selectBone(boneClick.bone)
      onStatus(
        t('权重刷目标骨骼：「{0}」——按住拖动刷权重（Alt=减少 / Shift=覆盖）', boneClick.bone)
      )
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const onWheel = (event: React.WheelEvent<HTMLDivElement>): void => {
    if (!isOwnEvent(event)) return
    const scene = sceneRef.current
    if (!scene) return
    const rect = event.currentTarget.getBoundingClientRect()
    const factor = event.deltaY > 0 ? 0.9 : 1.1
    scene.viewport.zoomAt(factor, event.clientX - rect.left, event.clientY - rect.top)
    scene.markDirty()
  }

  /**
   * 资源面板拖进来的图片：在落点建「插槽 + Region display」。
   *
   * 支持一次多张（资源面板里多选后整组拖动）：以落点为中心排成紧凑网格，避免互相盖住；
   * 全部在**同一次 update** 里创建，撤销时整组一起退回。
   * 宿主骨骼：鼠标下压着的那根（明确的「挂到它身上」意图），否则挂到层级根骨骼 `root` 下 ——
   * 刻意不看当前选中骨骼：列表里选着的骨骼常和这次拖入无关，静默挂过去很难发现。
   * 一根骨骼都没有（老工程 / 空白骨架）时提示先画一根骨骼。
   * 只在 Pose 态建档：插槽 / 附件属于绑定数据，Animate 态改 setup 会污染动画基线。
   */
  const onImageDrop = (event: React.DragEvent<HTMLDivElement>): void => {
    const scene = sceneRef.current
    const droppedNames = readImageDrag(event.dataTransfer)
    if (!scene || droppedNames.length === 0) return

    if (useModeStore.getState().mode !== 'pose') {
      onStatus(t('切到 Pose 状态才能把图片放进场景：插槽 / 附件属于绑定数据'))
      return
    }

    const store = useProjectStore.getState()
    // 按资源面板里的选择顺序保留；找不到的（刚被移除）跳过并计数
    const images = droppedNames
      .map((name) => store.document.images.find((item) => item.name === name))
      .filter((item): item is AuthoringImage => Boolean(item))
    const missing = droppedNames.length - images.length
    if (images.length === 0) {
      onStatus(t('找不到图片「{0}」（可能已被移除）', droppedNames[0]))
      return
    }

    const rect = event.currentTarget.getBoundingClientRect()
    const world = scene.viewport.screenToWorld(event.clientX - rect.left, event.clientY - rect.top)
    // 场景此前没有可见内容（如新建工程的第一次拖入）：落点聚焦 + 适配缩放，
    // 并阻止渲染循环随后又自动 fit 把视角拉走（表现为图片「不在鼠标位置」）
    const emptyScene = !scene.hasVisibleContent
    const hit = scene.pickBoneAt(world.x, world.y)
    let host = (hit && scene.runtime ? scene.runtime.asset.bones[hit.boneIndex]?.name : '') ?? ''
    // 没压在骨骼上就挂到层级根骨骼 root 下：插槽 / 附件与其他节点一样，都必须在 root 之下
    if (!host) host = rootBoneName(store.document.bones)
    if (!host) {
      onStatus(t('场景里还没有骨骼：先用「绑骨骼 (B)」画一根骨骼，再把图片拖进来'))
      return
    }

    // 多张排成网格；间隙按屏幕像素换算，缩放后间距观感一致
    const layout = gridDropLayout(
      images.map((image) => ({ width: image.width / PPU, height: image.height / PPU })),
      scene.viewport.pixelsToWorld(14)
    )

    const created: { slot: string; attachment: string }[] = []
    store.update(
      images.length > 1
        ? t('拖入 {0} 张图片创建插槽', images.length)
        : t('拖入图片创建插槽'),
      (draft) => {
      images.forEach((image, index) => {
        const target = { x: world.x + layout.offsets[index].x, y: world.y + layout.offsets[index].y }
        // 落点 → 骨骼局部坐标（宿主骨骼当前姿态下的显示空间）
        const local = scene.worldToBoneLocal(host, target.x, target.y) ?? target
        const result = createRegionFromImage(draft, {
          image: image.name,
          bone: host,
          width: image.width,
          height: image.height,
          position: local,
          skin: useSelectionStore.getState().skin
        })
        if (result) created.push(result)
      })
    })

    if (created.length === 0) {
      onStatus(t('无法用「{0}」创建插槽', images[0].name))
      return
    }
    // 插槽是单选模型：选中这一批里的第一个，多选拖拽时也只能单选
    const first = created[0]
    useSelectionStore.getState().selectAttachment(first.slot, first.attachment)
    if (emptyScene) {
      scene.autoFitDone = true
      scene.focusOnContent(world.x, world.y, layout.width, layout.height)
    }
    const skipped = missing > 0 ? t('；另有 {0} 张图片已不存在，未创建', missing) : ''
    if (created.length === 1) {
      onStatus(
        t('已创建插槽「{0}」：图片「{1}」作为 display 挂到骨骼「{2}」下', [
          first.slot,
          images[0].name,
          host
        ]) + skipped
      )
    } else {
      const names = images
        .slice(0, created.length)
        .map((image) => image.name)
        .join(t('、'))
      onStatus(t('已创建 {0} 个插槽（{1}）挂到骨骼「{2}」下', [created.length, names, host]) + skipped)
    }
  }

  /**
   * 骨架栏拖进视口：在落点建「插槽 + 嵌套骨架 display」。
   *
   * 规则与「拖图片」完全一致（子骨架也就是一个 displayObject）：
   * 宿主骨骼 = 鼠标下压着的那根，否则 root；Animate 态拒绝（插槽 / 附件属于绑定数据）。
   * 自引用 / 循环引用 / 超深同样在这里挡掉，与层级树拖放共用 `checkNestDrop`。
   */
  const onArmatureDrop = (event: React.DragEvent<HTMLDivElement>): void => {
    const scene = sceneRef.current
    const payload = getActiveTreeDrag()
    if (!scene || !payload || payload.kind !== 'armature') return

    if (useModeStore.getState().mode !== 'pose') {
      onStatus(t('切到 Pose 状态才能把骨架放进场景：插槽 / 附件属于绑定数据'))
      return
    }

    const store = useProjectStore.getState()
    const parent = store.document.armatureName
    if (parent === payload.name) {
      onStatus(t('不能把骨架拖到它自己的层级里'))
      return
    }
    const reason = checkNestDrop(store.skeletons, parent, payload.name)
    if (reason) {
      onStatus(t(reason))
      return
    }

    const rect = event.currentTarget.getBoundingClientRect()
    const world = scene.viewport.screenToWorld(event.clientX - rect.left, event.clientY - rect.top)
    const hit = scene.pickBoneAt(world.x, world.y)
    let host = (hit && scene.runtime ? scene.runtime.asset.bones[hit.boneIndex]?.name : '') ?? ''
    if (!host) host = rootBoneName(store.document.bones)
    if (!host) {
      onStatus(t('场景里还没有骨骼：先用「绑骨骼 (B)」画一根骨骼，再把骨架拖进来'))
      return
    }

    // 落点 → 宿主骨骼局部坐标（display 的位置就是这个偏移）
    const local = scene.worldToBoneLocal(host, world.x, world.y) ?? world
    const created: Array<{ slot: string; attachment: string }> = []
    store.update(t('嵌套骨架「{0}」', payload.name), (draft) => {
      const slotName = uniqueName(draft.slots.map((item) => item.name), payload.name)
      draft.slots.push(createAuthoringSlot({ name: slotName, bone: host, zOrder: draft.slots.length }))
      draft.skins[0]?.slots.push({ slot: slotName, attachments: [] })
      const result = addArmatureDisplay(draft, {
        slot: slotName,
        armature: payload.name,
        skin: useSelectionStore.getState().skin,
        position: local
      })
      if (result) created.push(result)
    })

    const first = created[0]
    if (!first) {
      onStatus(t('无法把骨架「{0}」放进场景', payload.name))
      return
    }
    useSelectionStore.getState().selectAttachment(first.slot, first.attachment)
    // 子骨架的包围盒要等下一帧网格建好才知道：留给渲染循环的自动适配（空场景时本来就会 fit）
    onStatus(
      t('已在骨骼「{0}」下新建插槽「{1}」，并挂上嵌套骨架「{2}」', [host, first.slot, payload.name])
    )
  }

  return (
    <div
      ref={hostRef}
      className="hao-checkerboard relative flex-1 overflow-hidden"
      onMouseDown={(e) => {
        if (!isOwnEvent(e)) return
        // 中键默认会触发浏览器的「自动滚动」（四向箭头 + 滚动页面），在 mousedown 阶段拦掉
        if (e.button === 1) e.preventDefault()
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={releasePointer}
      onPointerCancel={releasePointer}
      onPointerEnter={() => {
        if (bindIconRef.current) bindIconRef.current.style.visibility = ''
      }}
      // 离开视口（含移到弹层上，见 isOwnEvent）就把跟随图标藏起来 + 清掉悬停预览
      onPointerLeave={resetPointerPreview}
      onWheel={onWheel}
      onDoubleClick={(event) => {
        if (!isOwnEvent(event)) return
        // 网格 / FFD 工具下双击网格内部 = 插一个顶点（与 Alt+点击共用同一实现）
        if (tryInsertMeshVertex(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())) {
          return
        }
        sceneRef.current?.fit()
        onStatus(t('已适配视野'))
      }}
      onDragOver={(event) => {
        if (!isOwnEvent(event)) return
        // 接受：资源面板的图片 / 骨架栏拖出的骨架（树内移动其它节点不能落到视口）
        const treeDrag = hasTreeDrag(event.dataTransfer) ? getActiveTreeDrag() : null
        const armature = treeDrag?.kind === 'armature'
        if (!hasImageDrag(event.dataTransfer) && !armature) return
        // 内部拖拽在视口里处理完就停下，别冒泡去触发整窗的拖放兜底处理
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDrop={(event) => {
        if (!isOwnEvent(event)) return
        if (hasImageDrag(event.dataTransfer)) {
          event.preventDefault()
          event.stopPropagation()
          onImageDrop(event)
          return
        }
        const treeDrag = hasTreeDrag(event.dataTransfer) ? getActiveTreeDrag() : null
        if (treeDrag?.kind !== 'armature') return
        event.preventDefault()
        event.stopPropagation()
        onArmatureDrop(event)
      }}
      onContextMenu={(event) => {
        if (!isOwnEvent(event)) return
        event.preventDefault()
        // 右键菜单只服务 Pose / Animate（选择 / Pose 工具）下对 slot / display 的操作：
        // 权重刷 / 网格 / 顶点这些工具有自己的右键语义（收尾、结束绑定），别抢
        const tools = useToolStore.getState()
        /*
         * 顶点（网格）工具：右键 = **取消选择**。
         * 这个工具的左键已经改成「空白处拖动 = 框选顶点」，不点空白不再丢选中；
         * 取消选择因此挪到右键。画边界 / 布线这些子工具有自己的右键收尾语义，不掺和。
         */
        if (tools.tool === 'ffd') {
          if (tools.meshSubtool === 'edit') {
            if (useSelectionStore.getState().kind !== 'none') {
              useSelectionStore.getState().clear()
              onStatus(t('已取消选择（左键在空白处拖动可框选顶点）'))
            }
          }
          return
        }
        if (tools.tool !== 'select' && tools.tool !== 'pose') return
        const mode = useModeStore.getState().mode
        if (mode !== 'pose' && mode !== 'animate') return
        const world = toWorld(event)
        const scene = sceneRef.current
        if (!scene || !world) return
        /*
         * 鼠标在**骨骼 / 约束图标**上时右键不弹图片菜单：那里点下去选中的是骨骼
         * （与左键点选、悬停预览同一条判定，见上面 pointermove 里的 `overBoneUi`）。
         * 不拦的话，压在图片上的关节圈 / IK 把手右键会同时亮出图片菜单，选谁全看手快。
         */
        const overBoneUi =
          scene.pickBoneHandleAt(world.x, world.y) !== null || scene.pickConstraintTargetAt(world.x, world.y) !== null
        if (overBoneUi) return
        const hit = scene.pickAttachmentAt(world.x, world.y)
        if (!hit) return
        // 菜单**只认点中的附件**：选中骨骼 / 空白处右键都不弹（层级操作针对的就是被点中的这个插槽）
        // 右键谁就选谁（与左键一致），菜单标题和检查器都跟着切过去
        const selection = useSelectionStore.getState()
        if (selection.kind !== 'attachment' || selection.slot !== hit.slot || selection.attachment !== hit.attachment) {
          selection.selectAttachment(hit.slot, hit.attachment)
        }
        setSlotMenu({ x: event.clientX, y: event.clientY, slot: hit.slot, pose: mode === 'pose' })
      }}
      style={{ cursor: pointer.current.panning ? 'grabbing' : 'default' }}
    >
      {/* 绑定骨骼状态：一个「骨骼」图标跟在鼠标右下角，提示此时点视口是在选骨骼。
          pointer-events-none：别挡住视口自己的命中判定；初始放在视野外，鼠标一动就归位 */}
      {pendingWeightBone ? (
        <div
          ref={bindIconRef}
          className="pointer-events-none absolute z-30 flex size-6 items-center justify-center rounded-full border border-lime-400/80 bg-ink-900/85 text-lime-400 shadow-lg shadow-black/50"
          style={{ left: -9999, top: -9999 }}
        >
          <Bone size={14} />
        </div>
      ) : null}

      {/* 右键菜单：插槽层级操作
          （Pose 改 setup / Animate 打层级帧；Animate 态没有「删除」） */}
      {slotMenu ? (
        <ContextMenu
          x={slotMenu.x}
          y={slotMenu.y}
          title={t('插槽「{0}」', slotMenu.slot)}
          items={[...slotLayerMenuItems(slotMenu.slot, { pose: slotMenu.pose, onStatus })]}
          onClose={() => setSlotMenu(null)}
        />
      ) : null}
    </div>
  )
}

/*
 * 图集页来源记账见 `@render/imageSourceRegistry` 的模块级单例 `imageSources`：
 * 视图卸载时会清掉（下面 effect 的清理函数），新建项目 / 导入资源时由
 * `releaseDocumentAssets()` 清掉 —— 视口没挂载时也得能清，所以不放这儿。
 */

async function loadTextures(
  store: TextureStore | null,
  document: ReturnType<typeof useProjectStore.getState>['document'],
  imageAlpha: ImageAlphaCache | null
): Promise<void> {
  if (!store && !imageAlpha) return
  const platform = getPlatform()
  /*
   * 先释放「换了源路径 / 已不在清单里」的图集页。
   *
   * 不同资源的图集页常常**同名**（DragonBones 示例里 Dragon / DragonOpening / Ubbie_MeshAnim /
   * Demon 都叫 `texture.png`），而两个缓存都按名字做键：不释放就会继续用上一份贴图，
   * 新资源的 UV 是按新页尺寸归一化的，贴到旧图上整块错位 —— 看起来就像「零件位置不对」。
   */
  for (const name of imageSources.sync(document.images)) {
    store?.delete(name)
    imageAlpha?.delete(name)
  }
  // 并行加载：串行时一张张排队，最后一张读完前面才全部就绪（视口里先是白块，等得越久越明显）
  await Promise.all(
    document.images.map(async (image) => {
      // 纹理与 alpha 缓存的就绪状态分开判断：纹理已加载不代表像素拾取能采样了
      const ready = imageSources.has(image)
      const needTexture = store !== null && !(ready && store.has(image.name))
      const needAlpha = imageAlpha !== null && !(ready && imageAlpha.has(image.name))
      if (!needTexture && !needAlpha) return
      // imageUrl：Electron 会读文件字节给同源 blob:（协议 URL 跨源，WebGL 用不了）
      const url = await platform.imageUrl(image.path)
      if (!url) return
      if (needTexture && store) await store.load(image.name, url)
      if (needAlpha && imageAlpha) imageAlpha.ensure(image.name, url)
      imageSources.markLoaded(image)
    })
  )
}
