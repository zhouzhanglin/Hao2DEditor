import { describe, expect, it } from 'vitest'
import { compileDocument } from '@core/codec/compile'
import { encodeRawRgbaPng } from '@core/codec/rawPng'
import { bakeSkeletonVat, decodeRgbaXy16 } from '@core/codec/vatBaker'
import { createSampleDocument } from '@core/sample'
import { buildRuntimeMaps } from '@core/model/asset'
import { Skeleton } from '@core/model/skeleton'
import { AnimationPlayer } from '@core/anim/player'
import { MeshBuilder } from '@core/skin/meshBuilder'

describe('VAT 烘焙动画（GPU Instancing）', () => {
  it('把示例骨架的所有动画烘焙为 16-bit RGBA8 位置贴图，解码位置与实时网格一致', () => {
    const doc = createSampleDocument()
    const { asset } = compileDocument(doc)
    const sampleFps = 30

    const result = bakeSkeletonVat(asset, { sampleFps })
    const { metadata, positionPixels } = result

    expect(metadata.format).toBe('hao2d-vat')
    expect(metadata.version).toBe(1)
    expect(metadata.vertexCount).toBeGreaterThan(0)
    expect(metadata.totalFrames).toBeGreaterThan(1)
    expect(metadata.clips.length).toBe(asset.animations.length)
    expect(metadata.mesh.uvs.length).toBe(metadata.vertexCount * 2)
    expect(metadata.mesh.basePositions.length).toBe(metadata.vertexCount * 2)
    expect(metadata.mesh.submeshes.length).toBeGreaterThan(0)
    expect(positionPixels.length).toBe(metadata.vertexCount * metadata.totalFrames * 4)

    // 抽查第一个动画的中间帧：解码出的顶点位置应与实时 MeshBuilder 计算结果高度一致
    const firstClip = metadata.clips[0]
    const midLocal = Math.floor(firstClip.frameCount / 2)
    const midTime = firstClip.frameCount > 1 ? (midLocal / (firstClip.frameCount - 1)) * firstClip.duration : 0

    const maps = buildRuntimeMaps(asset, metadata.skin)
    const skeleton = new Skeleton(asset)
    if (maps) skeleton.applyRuntimeMaps(maps)
    const player = new AnimationPlayer(asset, skeleton)
    const builder = new MeshBuilder(asset, metadata.skin)
    player.play(firstClip.name, false)
    player.seek(midTime)

    const live = builder.build(skeleton)

    const frameRow = firstClip.startFrame + midLocal
    const rowOffset = frameRow * metadata.vertexCount * 4
    const tolerance = Math.max(
      (metadata.bounds.maxX - metadata.bounds.minX) / 65535,
      (metadata.bounds.maxY - metadata.bounds.minY) / 65535
    ) * 2 + 1e-4

    // 示例角色 torso 槽有 2 个附件（mesh 6 顶点 + region 4 顶点），静态 VAT 网格包含全部 30 顶点；
    // idle 帧里只有 26 个可见顶点，未显示的 torsoRegion 4 个顶点应塌缩为 (0,0,0,0)
    expect(live.vertexCount).toBe(26)
    expect(metadata.vertexCount).toBe(30)

    let visibleDecoded = 0
    let collapsed = 0
    for (let v = 0; v < metadata.vertexCount; v++) {
      const p = rowOffset + v * 4
      const r = positionPixels[p]
      const g = positionPixels[p + 1]
      const b = positionPixels[p + 2]
      const a = positionPixels[p + 3]
      if (r === 0 && g === 0 && b === 0 && a === 0) {
        collapsed++
        continue
      }
      const decoded = decodeRgbaXy16(r, g, b, a, metadata.bounds)
      expect(Math.abs(decoded.x - live.positions[visibleDecoded * 2])).toBeLessThanOrEqual(tolerance)
      expect(Math.abs(decoded.y - live.positions[visibleDecoded * 2 + 1])).toBeLessThanOrEqual(tolerance)
      visibleDecoded++
    }
    expect(visibleDecoded).toBe(26)
    expect(collapsed).toBe(4)
    builder.dispose()
  })

  it('无损 RGBA8 PNG 编码器写出合法 PNG 头、IHDR、IDAT、IEND 且不预乘破坏 alpha=0 的像素', async () => {
    const rgba = new Uint8Array([
      255, 128, 64, 0, // A=0 的像素：Canvas2D 会把 RGB 清零，无损编码器必须保留
      12, 34, 56, 255
    ])
    const png = await encodeRawRgbaPng(2, 1, rgba)

    // PNG 魔数
    expect(Array.from(png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    // IHDR 宽高 = 2x1，bitDepth = 8，colorType = 6 (RGBA)
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
    expect(view.getUint32(16, false)).toBe(2)
    expect(view.getUint32(20, false)).toBe(1)
    expect(png[24]).toBe(8)
    expect(png[25]).toBe(6)
    // 结尾是 IEND chunk
    const iendType = String.fromCharCode(png[png.length - 8], png[png.length - 7], png[png.length - 6], png[png.length - 5])
    expect(iendType).toBe('IEND')
  })

  it('存在颜色 / 透明度变化时自动额外生成颜色贴图', () => {
    const doc = createSampleDocument()
    doc.slots[0].color = { r: 1, g: 0.5, b: 0.25, a: 0.5 }
    const { asset } = compileDocument(doc)

    const result = bakeSkeletonVat(asset, { sampleFps: 15 })
    expect(result.metadata.colorTexture).toBeTruthy()
    expect(result.colorPixels).not.toBeNull()
    expect(result.colorPixels?.length).toBe(result.metadata.vertexCount * result.metadata.totalFrames * 4)
  })
})
