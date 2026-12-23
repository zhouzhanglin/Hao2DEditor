import { AnimationPlayer } from '../anim/player'
import { lastKeyframeTime } from '../model/animation'
import { buildRuntimeMaps } from '../model/asset'
import type { RuntimeAsset } from '../model/asset'
import { Skeleton } from '../model/skeleton'
import { AttachmentType } from '../model/types'
import { MeshBuilder } from '../skin/meshBuilder'
import { clamp01 } from '../math/utils'
import { RUNTIME_PPU } from './runtimeSkeJson'
import { t } from '@i18n'

export interface VatBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

export interface VatSubmesh {
  /** 指向 textures 数组里的图集页下标 */
  materialIndex: number
  blendMode: number
  indices: number[]
}

export interface VatEvent {
  time: number
  name: string
  stringParam: string
  intParam: number
  floatParam: number
}

export interface VatClipInfo {
  name: string
  /** 在 VAT 贴图中的起始行（0-based，自顶向下） */
  startFrame: number
  /** 该动画占用的总行数（帧数） */
  frameCount: number
  /** 动画时长（秒） */
  duration: number
  /** 实际采样帧率 */
  fps: number
  /** 动画事件关键帧（按 time 升序；无事件时可省略） */
  events?: VatEvent[]
}

export interface VatMetadata {
  format: 'hao2d-vat'
  version: 1
  armatureName: string
  skin: string
  ppu: number
  sampleFps: number
  vertexCount: number
  totalFrames: number
  positionTexture: string
  colorTexture: string | null
  encoding: {
    type: 'rgba8-xy16'
    channelLayout: 'R=X_hi, G=X_lo, B=Y_hi, A=Y_lo'
    rowOrder: 'top-to-bottom'
    filter: 'point'
    colorSpace: 'linear'
  }
  bounds: VatBounds
  textures: string[]
  mesh: {
    vertexCount: number
    /** 展平的静态 UV：[u0, v0, u1, v1, ...] */
    uvs: number[]
    /** 展平的默认绑定姿态位置：[x0, y0, ...]（用于编辑器预览与静态包围盒） */
    basePositions: number[]
    submeshes: VatSubmesh[]
  }
  clips: VatClipInfo[]
}

export interface VatBakeOptions {
  /** 采样帧率；缺省使用骨架自身 frameRate（通常 30） */
  sampleFps?: number
  /** 烘焙使用的皮肤名；缺省为骨架默认皮肤 */
  skin?: string
  /** 位置贴图文件名（写入 metadata.positionTexture） */
  positionTextureName?: string
  /** 颜色贴图文件名（存在颜色/透明度动画时写入 metadata.colorTexture） */
  colorTextureName?: string
}

export interface VatBakeResult {
  metadata: VatMetadata
  /** 原始 RGBA8 位置贴图像素（width = vertexCount, height = totalFrames） */
  positionPixels: Uint8Array
  /** 原始 RGBA8 颜色贴图像素；若全白不透明则为 null */
  colorPixels: Uint8Array | null
  warnings: string[]
}

interface BakedPart {
  slotIndex: number
  displayIndex: number
  vertexOffset: number
  vertexCount: number
}

/** 16-bit 归一化解码（与示例 Shader 逐位一致，单测也可直接复用） */
export function decodeRgbaXy16(
  r: number,
  g: number,
  b: number,
  a: number,
  bounds: VatBounds
): { x: number; y: number } {
  const nx = (r * 256 + g) / 65535
  const ny = (b * 256 + a) / 65535
  return {
    x: bounds.minX + (bounds.maxX - bounds.minX) * nx,
    y: bounds.minY + (bounds.maxY - bounds.minY) * ny
  }
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

/**
 * 将单个骨骼动画资源烘焙为 GPU Instancing 可用的顶点动画贴图（VAT）。
 *
 * 思路：
 * 1. 先按默认绘制顺序把当前皮肤下所有可渲染附件（Region / Mesh）拼成一份拓扑固定的静态网格；
 * 2. 逐动画、逐采样帧用 `AnimationPlayer` + `MeshBuilder` 计算最终世界顶点位置（完整保留骨骼蒙皮、
 *    IK / 变换 / 路径 / 物理约束与 FFD 变形）；
 * 3. 当某附件在当前帧不可见或被换装切换掉时，将其顶点塌缩为退化三角形（编码为 0,0,0,0 → minX,minY），
 *    GPU 光栅化阶段会自动剔除零面积三角形；
 * 4. 所有可见顶点按全局包围盒归一化为 16-bit 精度并打包进 RGBA8 贴图（R=X高8位, G=X低8位, B=Y高8位, A=Y低8位）；
 *    若存在非白色或透明度变化，额外生成一份 RGBA8 颜色贴图。
 */
export function bakeSkeletonVat(asset: RuntimeAsset, options: VatBakeOptions = {}): VatBakeResult {
  const warnings: string[] = []
  const sampleFps =
    options.sampleFps && Number.isFinite(options.sampleFps) && options.sampleFps > 0
      ? Math.round(options.sampleFps)
      : Math.max(1, Math.round(asset.frameRate || 30))
  const skinName = options.skin ?? asset.defaultSkin ?? ''
  const maps = buildRuntimeMaps(asset, skinName)

  const skeleton = new Skeleton(asset)
  if (maps) skeleton.applyRuntimeMaps(maps)
  else skeleton.setToSetupPose()
  const builder = new MeshBuilder(asset, skinName)

  const parts: BakedPart[] = []
  const uvs: number[] = []
  const basePositions: number[] = []
  const submeshes: VatSubmesh[] = []

  let hasClipping = false
  let hasNested = false

  // 1. 构造统一静态网格：收集当前皮肤下所有插槽的可渲染附件
  if (maps) {
    for (let si = 0; si < asset.slots.length; si++) {
      const k = maps.skinOfSlot[si]
      if (k < 0) continue
      const attachments = maps.skinArr[k].attachments
      for (let di = 0; di < attachments.length; di++) {
        const attachment = maps.resolved[si]?.[di] ?? attachments[di]
        if (attachment.type === AttachmentType.Clipping) {
          hasClipping = true
          continue
        }
        if (attachment.type === AttachmentType.Armature) {
          hasNested = true
          continue
        }
        if (attachment.type !== AttachmentType.Region && attachment.type !== AttachmentType.Mesh) {
          continue
        }

        const prevVisible = skeleton.slotVisible[si]
        const prevDisplay = skeleton.slotDisplayIndex[si]
        skeleton.slotVisible[si] = 1
        skeleton.slotDisplayIndex[si] = di
        builder.isolateSlot = si
        builder.isolateDisplay = di
        const built = builder.build(skeleton)
        skeleton.slotVisible[si] = prevVisible
        skeleton.slotDisplayIndex[si] = prevDisplay

        if (built.vertexCount === 0 || built.groups.length === 0) continue

        const vertexOffset = uvs.length / 2
        for (let v = 0; v < built.vertexCount; v++) {
          uvs.push(round6(built.uvs[v * 2]), round6(built.uvs[v * 2 + 1]))
          basePositions.push(round6(built.positions[v * 2]), round6(built.positions[v * 2 + 1]))
        }

        for (const group of built.groups) {
          if (group.indexCount === 0) continue
          const last = submeshes[submeshes.length - 1]
          let target: VatSubmesh
          if (last && last.materialIndex === group.materialIndex && last.blendMode === group.blendMode) {
            target = last
          } else {
            target = { materialIndex: group.materialIndex, blendMode: group.blendMode, indices: [] }
            submeshes.push(target)
          }
          for (let i = 0; i < group.indexCount; i++) {
            target.indices.push(vertexOffset + group.indices[i])
          }
        }

        parts.push({
          slotIndex: si,
          displayIndex: di,
          vertexOffset,
          vertexCount: built.vertexCount
        })
      }
    }
  }

  if (hasClipping) {
    warnings.push(t('骨架包含遮罩（Clipping）附件：静态 VAT 网格不支持动态裁剪，已跳过遮罩'))
  }
  if (hasNested) {
    warnings.push(t('骨架包含嵌套子骨架（Armature）附件：VAT 仅烘焙当前骨架自身几何'))
  }
  if (asset.animations.some((anim) => anim.drawOrder.length > 0)) {
    warnings.push(t('动画包含绘制顺序（drawOrder）关键帧：静态 VAT 网格将沿用默认绘制顺序'))
  }

  const vertexCount = uvs.length / 2
  const posTexName = options.positionTextureName ?? `${asset.armatureName}_vat_pos.png`
  const colorTexName = options.colorTextureName ?? `${asset.armatureName}_vat_color.png`

  if (vertexCount === 0) {
    builder.dispose()
    warnings.push(t('当前骨架没有可烘焙的可见网格顶点'))
    return {
      metadata: {
        format: 'hao2d-vat',
        version: 1,
        armatureName: asset.armatureName,
        skin: skinName,
        ppu: RUNTIME_PPU,
        sampleFps,
        vertexCount: 0,
        totalFrames: 0,
        positionTexture: posTexName,
        colorTexture: null,
        encoding: {
          type: 'rgba8-xy16',
          channelLayout: 'R=X_hi, G=X_lo, B=Y_hi, A=Y_lo',
          rowOrder: 'top-to-bottom',
          filter: 'point',
          colorSpace: 'linear'
        },
        bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0 },
        textures: [...asset.textureNames],
        mesh: { vertexCount: 0, uvs: [], basePositions: [], submeshes: [] },
        clips: []
      },
      positionPixels: new Uint8Array(0),
      colorPixels: null,
      warnings
    }
  }

  // 2. 逐动画、逐帧采样所有顶点位置与颜色
  const player = new AnimationPlayer(asset, skeleton)
  const clips: VatClipInfo[] = []
  const rawFramesPos: Float32Array[] = []
  const rawFramesVis: Uint8Array[] = []
  const rawFramesColor: Uint8Array[] = []

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let hasColorVariation = false

  const sampleCurrentPose = (): void => {
    const pos = new Float32Array(vertexCount * 2)
    const vis = new Uint8Array(vertexCount)
    const col = new Uint8Array(vertexCount * 4)

    for (const part of parts) {
      const visible =
        skeleton.slotVisible[part.slotIndex] &&
        skeleton.slotDisplayIndex[part.slotIndex] === part.displayIndex
      if (!visible) continue

      builder.isolateSlot = part.slotIndex
      builder.isolateDisplay = part.displayIndex
      const built = builder.build(skeleton)
      const count = Math.min(part.vertexCount, built.vertexCount)
      for (let v = 0; v < count; v++) {
        const dst = part.vertexOffset + v
        const x = built.positions[v * 2]
        const y = built.positions[v * 2 + 1]
        pos[dst * 2] = x
        pos[dst * 2 + 1] = y
        vis[dst] = 1
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y

        const r = Math.round(clamp01(built.colors[v * 4]) * 255)
        const g = Math.round(clamp01(built.colors[v * 4 + 1]) * 255)
        const b = Math.round(clamp01(built.colors[v * 4 + 2]) * 255)
        const a = Math.round(clamp01(built.colors[v * 4 + 3]) * 255)
        col[dst * 4] = r
        col[dst * 4 + 1] = g
        col[dst * 4 + 2] = b
        col[dst * 4 + 3] = a
        if (r !== 255 || g !== 255 || b !== 255 || a !== 255) {
          hasColorVariation = true
        }
      }
    }

    rawFramesPos.push(pos)
    rawFramesVis.push(vis)
    rawFramesColor.push(col)
  }

  if (asset.animations.length === 0) {
    player.stop()
    sampleCurrentPose()
    clips.push({ name: 'setup', startFrame: 0, frameCount: 1, duration: 0, fps: sampleFps })
  } else {
    for (const anim of asset.animations) {
      const startFrame = rawFramesPos.length
      const duration = Math.max(0, anim.duration > 0 ? anim.duration : lastKeyframeTime(anim))
      const frameCount = duration <= 1e-6 ? 1 : Math.max(2, Math.round(duration * sampleFps) + 1)

      player.stop()
      player.play(anim.name, false)
      player.seek(0)
      sampleCurrentPose()

      if (frameCount > 1) {
        const dt = duration / (frameCount - 1)
        for (let f = 1; f < frameCount; f++) {
          player.update(dt)
          sampleCurrentPose()
        }
      }

      const clipInfo: VatClipInfo = {
        name: anim.name,
        startFrame,
        frameCount,
        duration: round6(duration),
        fps: sampleFps
      }
      if (anim.events && anim.events.length > 0) {
        clipInfo.events = anim.events
          .map((ev) => ({
            time: round6(ev.time),
            name: ev.name,
            stringParam: ev.stringParam ?? '',
            intParam: ev.intParam ?? 0,
            floatParam: ev.floatParam ?? 0
          }))
          .sort((a, b) => a.time - b.time)
      }
      clips.push(clipInfo)
    }
  }

  builder.dispose()

  const totalFrames = rawFramesPos.length
  const emptyBounds = minX > maxX || minY > maxY
  const bounds: VatBounds = emptyBounds
    ? { minX: 0, maxX: 0, minY: 0, maxY: 0 }
    : { minX: round6(minX), maxX: round6(maxX), minY: round6(minY), maxY: round6(maxY) }
  const spanX = Math.max(1e-5, bounds.maxX - bounds.minX)
  const spanY = Math.max(1e-5, bounds.maxY - bounds.minY)

  // 3. 编码为 RGBA8 16-bit 精度位置贴图（以及可选的颜色贴图）
  const positionPixels = new Uint8Array(vertexCount * totalFrames * 4)
  const colorPixels = hasColorVariation ? new Uint8Array(vertexCount * totalFrames * 4) : null

  for (let f = 0; f < totalFrames; f++) {
    const pos = rawFramesPos[f]
    const vis = rawFramesVis[f]
    const col = rawFramesColor[f]
    const rowOffset = f * vertexCount * 4
    for (let v = 0; v < vertexCount; v++) {
      const p = rowOffset + v * 4
      if (vis[v] === 0) {
        // 不可见附件：所有顶点塌缩到 (minX, minY)（零面积三角形，GPU 自动剔除）
        positionPixels[p] = 0
        positionPixels[p + 1] = 0
        positionPixels[p + 2] = 0
        positionPixels[p + 3] = 0
        if (colorPixels) {
          colorPixels[p] = 0
          colorPixels[p + 1] = 0
          colorPixels[p + 2] = 0
          colorPixels[p + 3] = 0
        }
        continue
      }
      const nx = clamp01((pos[v * 2] - bounds.minX) / spanX)
      const ny = clamp01((pos[v * 2 + 1] - bounds.minY) / spanY)
      const qx = Math.round(nx * 65535)
      const qy = Math.round(ny * 65535)
      positionPixels[p] = (qx >>> 8) & 0xff
      positionPixels[p + 1] = qx & 0xff
      positionPixels[p + 2] = (qy >>> 8) & 0xff
      positionPixels[p + 3] = qy & 0xff
      if (colorPixels) {
        colorPixels[p] = col[v * 4]
        colorPixels[p + 1] = col[v * 4 + 1]
        colorPixels[p + 2] = col[v * 4 + 2]
        colorPixels[p + 3] = col[v * 4 + 3]
      }
    }
  }

  return {
    metadata: {
      format: 'hao2d-vat',
      version: 1,
      armatureName: asset.armatureName,
      skin: skinName,
      ppu: RUNTIME_PPU,
      sampleFps,
      vertexCount,
      totalFrames,
      positionTexture: posTexName,
      colorTexture: colorPixels ? colorTexName : null,
      encoding: {
        type: 'rgba8-xy16',
        channelLayout: 'R=X_hi, G=X_lo, B=Y_hi, A=Y_lo',
        rowOrder: 'top-to-bottom',
        filter: 'point',
        colorSpace: 'linear'
      },
      bounds,
      textures: [...asset.textureNames],
      mesh: {
        vertexCount,
        uvs,
        basePositions,
        submeshes
      },
      clips
    },
    positionPixels,
    colorPixels,
    warnings
  }
}
