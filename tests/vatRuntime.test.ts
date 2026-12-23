import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compileDocument } from '@core/codec/compile'
import { bakeSkeletonVat } from '@core/codec/vatBaker'
import { createSampleDocument } from '@core/sample'
import { VatInstanceController, parseVatMetadata } from '../src/main/preview/vatInstanceCore'

describe('VAT GPU Instancing 运行时控制器', () => {
  it('能管理多实例独立播放不同动画、进度、变换、显隐与染色', () => {
    const { asset } = compileDocument(createSampleDocument())
    const { metadata } = bakeSkeletonVat(asset, { sampleFps: 30 })
    const parsed = parseVatMetadata(JSON.stringify(metadata))

    const ctrl = new VatInstanceController(parsed, { maxInstances: 10, count: 3 })
    expect(ctrl.count).toBe(3)
    expect(ctrl.maxInstances).toBe(10)
    expect(ctrl.clipNames).toEqual(metadata.clips.map((c) => c.name))

    // 实例 0 播放 idle，实例 1 播放 swap，实例 2 隐藏
    expect(ctrl.play(0, metadata.clips[0].name, true, 0)).toBe(true)
    expect(ctrl.play(1, metadata.clips[1].name, false, 0)).toBe(true)
    ctrl.setVisible(2, false)
    ctrl.setTransform(1, 5, -3, Math.PI / 2, 2, 3, 1)
    ctrl.setTint(0, 1, 0.5, 0.25, 0.8)

    ctrl.update(0.25)

    // 实例 0：起始帧与 clip 0 对齐，localFrame 前进
    expect(ctrl.animBuffer[0]).toBe(metadata.clips[0].startFrame)
    expect(ctrl.animBuffer[1]).toBe(metadata.clips[0].frameCount)
    expect(ctrl.animBuffer[2]).toBeGreaterThan(0)
    expect(ctrl.animBuffer[3]).toBe(1)

    // 实例 1：起始帧与 clip 1 对齐，2D 仿射矩阵（旋转 90° + scale 2,3 + 平移 5,-3）正确
    expect(ctrl.animBuffer[4]).toBe(metadata.clips[1].startFrame)
    expect(ctrl.transform2dA[4]).toBeCloseTo(0, 5)
    expect(ctrl.transform2dA[5]).toBeCloseTo(2, 5)
    expect(ctrl.transform2dA[6]).toBeCloseTo(-3, 5)
    expect(ctrl.transform2dA[7]).toBeCloseTo(0, 5)
    expect(ctrl.transform2dT[2]).toBe(5)
    expect(ctrl.transform2dT[3]).toBe(-3)

    // 实例 2：不可见标志为 0
    expect(ctrl.animBuffer[11]).toBe(0)

    // 实例 0 染色
    expect(ctrl.colorBuffer[0]).toBeCloseTo(1)
    expect(ctrl.colorBuffer[1]).toBeCloseTo(0.5)
    expect(ctrl.colorBuffer[2]).toBeCloseTo(0.25)
    expect(ctrl.colorBuffer[3]).toBeCloseTo(0.8)
  })

  it('构建产物 hao2d-three.js 与 hao2d-pixi.js 均导出 createVatInstanced GPU Instancing API', () => {
    const root = resolve(process.cwd(), 'resources/runtimes')
    const threeBundle = readFileSync(resolve(root, 'hao2d-three.js'), 'utf8')
    const pixiBundle = readFileSync(resolve(root, 'hao2d-pixi.js'), 'utf8')

    expect(threeBundle).toContain('createVatInstanced')
    expect(threeBundle).toContain('ThreeVatInstancedView')
    expect(pixiBundle).toContain('createVatInstanced')
    expect(pixiBundle).toContain('PixiVatInstancedView')
  })

  it('烘焙并派发多实例动画事件（含 0 时刻事件、参数与循环回卷）', () => {
    const { asset } = compileDocument(createSampleDocument())
    asset.animations[0].events = [
      { time: 0, name: 'start', stringParam: 's0', intParam: 1, floatParam: 0.5 },
      { time: 0.4, name: 'footstep', stringParam: 'left', intParam: 2, floatParam: 1.25 }
    ]
    const { metadata } = bakeSkeletonVat(asset, { sampleFps: 30 })
    expect(metadata.clips[0].events?.length).toBe(2)

    const seen: string[] = []
    const ctrl = new VatInstanceController(metadata, {
      maxInstances: 4,
      count: 2,
      onEvent: (ev) => seen.push(`${ev.instanceIndex}:${ev.name}:${ev.stringParam}`)
    })
    ctrl.play(0, metadata.clips[0].name, true, 0)
    ctrl.play(1, metadata.clips[0].name, false, 0.2)

    ctrl.update(0.45)
    expect(seen).toEqual(['0:start:s0', '0:footstep:left', '1:footstep:left'])
    const batch = ctrl.takeEvents()
    expect(batch.length).toBe(3)
    expect(batch[1].intParam).toBe(2)
    expect(batch[1].floatParam).toBeCloseTo(1.25)
    expect(ctrl.takeEvents()).toEqual([])

    seen.length = 0
    ctrl.update(metadata.clips[0].duration)
    // 实例 0 循环回卷再次触发 start 与 footstep；实例 1 已停在末尾不再触发
    expect(seen).toEqual(['0:start:s0', '0:footstep:left'])
  })
})
