import { readFile } from 'node:fs/promises'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bindWasmEngine, resetWasmEngine } from '@editor/wasmEngine'
import { autoGenerateRegionMesh } from '@editor/commands/authoringCommands'
import { buildAutoMesh, buildAutoMeshInJavaScript } from '@core/mesh/autoMesh'
import type { AlphaMask, AutoMeshResult, UvRect } from '@core/mesh/autoMesh'
import { setAutoMeshKernel } from '@core/mesh/autoMeshWorkspace'
import {
  createAuthoringAttachment,
  createAuthoringBone,
  createAuthoringSlot,
  createEmptyDocument
} from '@core/model/authoring'
import type { EditorDocument } from '@core/model/authoring'

let instance: WebAssembly.Instance

beforeAll(async () => {
  const loaded = await WebAssembly.instantiate(
    await readFile(new URL('../src/generated/hao2d_engine.wasm', import.meta.url))
  )
  instance = loaded.instance
})

beforeEach(() => {
  bindWasmEngine(instance)
})

afterEach(() => {
  resetWasmEngine()
})

function maskOf(width: number, height: number, opaque: (x: number, y: number) => boolean): AlphaMask {
  const alpha = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) alpha[y * width + x] = opaque(x, y) ? 255 : 0
  }
  return { width, height, alpha }
}

const FULL_UV: UvRect = { u0: 0, v0: 0, u1: 1, v1: 1 }

function expectMeshesMatch(actual: AutoMeshResult | null, expected: AutoMeshResult | null): void {
  if (!expected) {
    expect(actual).toBeNull()
    return
  }
  expect(actual).not.toBeNull()
  const a = actual!
  expect(a.vertices.length).toBe(expected.vertices.length)
  for (let i = 0; i < expected.vertices.length; i++) {
    expect(a.vertices[i].x).toBeCloseTo(expected.vertices[i].x, 5)
    expect(a.vertices[i].y).toBeCloseTo(expected.vertices[i].y, 5)
  }
  expect(a.uvs.length).toBe(expected.uvs.length)
  for (let i = 0; i < expected.uvs.length; i++) {
    expect(a.uvs[i]).toBeCloseTo(expected.uvs[i], 6)
  }
  expect(a.triangles).toEqual(expected.triangles)
  expect(a.edges).toEqual(expected.edges)
  expect(a.hull).toBe(expected.hull)
  expect(a.mask.width).toBe(expected.mask.width)
  expect(a.mask.height).toBe(expected.mask.height)
  expect(a.mask.coverage).toBeCloseTo(expected.mask.coverage, 6)
}

function compare(mask: AlphaMask, params: Parameters<typeof buildAutoMesh>[1]): void {
  const expected = buildAutoMeshInJavaScript(mask, params)
  const actual = buildAutoMesh(mask, params)
  expectMeshesMatch(actual, expected)
}

describe('自动网格：WASM 与 JS 参考实现对拍', () => {
  it('实心矩形 / 凹形 / 带孔洞轮廓', () => {
    const square = maskOf(100, 100, (x, y) => x >= 20 && x < 80 && y >= 20 && y < 80)
    compare(square, { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 8 })

    const concave = maskOf(100, 100, (x, y) => {
      const vertical = x >= 10 && x < 40 && y >= 10 && y < 90
      const horizontal = x >= 10 && x < 90 && y >= 10 && y < 40
      return vertical || horizontal
    })
    compare(concave, { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 8 })

    const ring = maskOf(100, 100, (x, y) => {
      const inOuter = x >= 10 && x < 90 && y >= 10 && y < 90
      const inHole = x >= 30 && x < 70 && y >= 30 && y < 70
      return inOuter && !inHole
    })
    compare(ring, { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 8 })
  })

  it('圆形轮廓与细分数 / maxVertices 上限', () => {
    const circle = maskOf(200, 200, (x, y) => {
      const dx = x - 100
      const dy = y - 100
      return dx * dx + dy * dy < 80 * 80
    })
    compare(circle, { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 3 })
    compare(circle, { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 8 })
    compare(circle, { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 20 })
    compare(circle, { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 24, maxVertices: 12 })
    compare(circle, { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 24, maxVertices: 4 })
  })

  it('非正方形遮罩、UV 子矩形与降采样', () => {
    const tall = maskOf(120, 240, (x, y) => x >= 10 && x < 110 && y >= 30 && y < 210)
    compare(tall, {
      size: { x: 8, y: 14 },
      uvRect: { u0: 0.25, v0: 0.1, u1: 0.5, v1: 0.6 },
      divisions: 8
    })

    const large = maskOf(900, 450, (x, y) => {
      const dx = x - 300
      const dy = y - 225
      return dx * dx + dy * dy < 160 * 160
    })
    compare(large, {
      size: { x: 12, y: 6 },
      uvRect: FULL_UV,
      divisions: 8,
      maskLimit: 64
    })
  })

  it('按 uvRect 裁切整图：不被其它更大的部件带跑', () => {
    const mask = maskOf(100, 100, (x, y) => {
      const left = x >= 10 && x < 40 && y >= 10 && y < 90
      const right = x >= 60 && x < 90 && y >= 10 && y < 40
      return left || right
    })
    compare(mask, {
      size: { x: 8, y: 8 },
      uvRect: { u0: 0.5, v0: 0, u1: 1, v1: 1 },
      divisions: 8
    })
  })

  it('阈值与空输入 / 全透明边界', () => {
    const alpha = new Uint8Array(40 * 40)
    for (let y = 0; y < 40; y++) {
      for (let x = 0; x < 40; x++) alpha[y * 40 + x] = x < 20 ? 100 : 220
    }
    compare(
      { width: 40, height: 40, alpha },
      { size: { x: 4, y: 4 }, uvRect: FULL_UV, divisions: 4, threshold: 150 }
    )
    compare(maskOf(64, 64, () => false), { size: { x: 4, y: 4 }, uvRect: FULL_UV, divisions: 4 })
    compare(maskOf(1, 1, () => true), { size: { x: 1, y: 1 }, uvRect: FULL_UV, divisions: 4 })
  })

  it('内核报错或 WASM 未绑定时回退 JS 实现', () => {
    const mask = maskOf(100, 100, (x, y) => x >= 20 && x < 80 && y >= 20 && y < 80)
    const params = { size: { x: 10, y: 10 }, uvRect: FULL_UV, divisions: 8 }
    const expected = buildAutoMeshInJavaScript(mask, params)
    setAutoMeshKernel(() => ({ status: 'error' }))
    expectMeshesMatch(buildAutoMesh(mask, params), expected)

    resetWasmEngine()
    expectMeshesMatch(buildAutoMesh(mask, params), expected)
  })
})

describe('autoGenerateRegionMesh：WASM 路径与 JS 路径一致', () => {
  function regionDocument(): EditorDocument {
    const doc = createEmptyDocument('t')
    doc.bones = [createAuthoringBone({ name: 'root', length: 1 })]
    doc.slots = [createAuthoringSlot({ name: 'body', bone: 'root', attachment: 'art' })]
    doc.skins = [
      {
        name: 'default',
        slots: [
          {
            slot: 'body',
            attachments: [
              createAuthoringAttachment({
                name: 'art',
                type: 'region',
                image: 'a.png',
                size: { x: 4, y: 3 },
                uvs: [0, 0, 1, 0, 1, 1, 0, 1]
              })
            ]
          }
        ]
      }
    ]
    doc.images = [{ name: 'a.png', path: '/art/a.png', width: 100, height: 100, loose: true }]
    return doc
  }

  it('生成结果一致，全透明图片保持 Region 不变', () => {
    const mask = maskOf(100, 100, (x, y) => x >= 20 && x < 80 && y >= 20 && y < 80)
    bindWasmEngine(instance)
    const wasmDoc = regionDocument()
    const wasmResult = autoGenerateRegionMesh(wasmDoc, 'body', 'art', mask, 8)
    const wasmAttachment = wasmDoc.skins[0].slots[0].attachments[0]
    expect(wasmResult).toBeTruthy()

    resetWasmEngine()
    const jsDoc = regionDocument()
    const jsResult = autoGenerateRegionMesh(jsDoc, 'body', 'art', mask, 8)
    const jsAttachment = jsDoc.skins[0].slots[0].attachments[0]
    expect(wasmResult).toEqual(jsResult)
    expect(wasmAttachment.type).toBe('mesh')
    expect(wasmAttachment.hull).toBe(jsAttachment.hull)
    expect(wasmAttachment.triangles).toEqual(jsAttachment.triangles)
    expect(wasmAttachment.edges).toEqual(jsAttachment.edges)
    expect(wasmAttachment.uvs.length).toBe(jsAttachment.uvs.length)
    for (let i = 0; i < jsAttachment.uvs.length; i++) {
      expect(wasmAttachment.uvs[i]).toBeCloseTo(jsAttachment.uvs[i], 6)
    }
    expect(wasmAttachment.vertices.length).toBe(jsAttachment.vertices.length)
    for (let i = 0; i < jsAttachment.vertices.length; i++) {
      expect(wasmAttachment.vertices[i].x).toBeCloseTo(jsAttachment.vertices[i].x, 5)
      expect(wasmAttachment.vertices[i].y).toBeCloseTo(jsAttachment.vertices[i].y, 5)
      expect(wasmAttachment.vertices[i].weights).toEqual([{ bone: 'root', weight: 1 }])
    }

    bindWasmEngine(instance)
    const emptyDoc = regionDocument()
    expect(autoGenerateRegionMesh(emptyDoc, 'body', 'art', maskOf(100, 100, () => false), 8)).toBeNull()
    expect(emptyDoc.skins[0].slots[0].attachments[0].type).toBe('region')
  })
})
