import { readFile } from 'node:fs/promises'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { bindWasmEngine, resetWasmEngine } from '@editor/wasmEngine'
import { autoWeights, autoWeightsInJavaScript } from '@editor/commands/authoringCommands'
import type { AutoWeightMethod, VertexSample } from '@editor/commands/authoringCommands'
import { compileDocument } from '@core/codec/compile'
import { getAutoWeightKernel, setAutoWeightKernel } from '@core/mesh/autoWeightsWorkspace'
import {
  createAuthoringAttachment,
  createAuthoringBone,
  createAuthoringSlot,
  createEmptyDocument
} from '@core/model/authoring'
import type { AuthoringAttachment, EditorDocument } from '@core/model/authoring'

let instance: WebAssembly.Instance

beforeAll(async () => {
  const loaded = await WebAssembly.instantiate(
    await readFile(new URL('../src/generated/hao2d_engine.wasm', import.meta.url))
  )
  instance = loaded.instance
})

afterEach(() => {
  resetWasmEngine()
})

interface BoneInput {
  name: string
  ax: number
  ay: number
  bx: number
  by: number
}

interface MeshFixture {
  doc: EditorDocument
  mesh: AuthoringAttachment
  samples: VertexSample[]
}

function meshFixture(
  points: Array<{ x: number; y: number }>,
  triangles: number[],
  triangleName = 'a',
  extra?: (doc: EditorDocument) => void
): MeshFixture {
  const doc = createEmptyDocument('w')
  doc.bones = [
    createAuthoringBone({ name: 'root', length: 20 }),
    createAuthoringBone({ name: 'left', parent: 'root', length: 20 }),
    createAuthoringBone({ name: 'right', parent: 'root', length: 20 })
  ]
  extra?.(doc)
  doc.slots = [createAuthoringSlot({ name: 's', bone: 'root', attachment: triangleName })]
  const mesh = createAuthoringAttachment({
    name: triangleName,
    type: 'mesh',
    vertices: points.map((point) => ({ ...point, weights: [] })),
    uvs: points.flatMap((point) => [point.x / 3, point.y]),
    triangles,
    edges: [],
    hull: points.length
  })
  mesh.bones = ['left', 'right']
  doc.skins = [{ name: 'default', slots: [{ slot: 's', attachments: [mesh] }] }]
  const samples = points.map((point, vertex) => ({
    slot: 's',
    attachment: triangleName,
    vertex,
    x: point.x,
    y: point.y
  }))
  return { doc, mesh, samples }
}

/** 发夹形网格：两条平行横带只在右端相连，用来区分表面距离与直线距离。 */
function hairpinFixture(): MeshFixture {
  const points: Array<{ x: number; y: number }> = []
  for (const y of [0, 0.1, 0.25, 0.35]) for (const x of [0, 1, 2, 3]) points.push({ x, y })
  const quad = (a: number, b: number, c: number, d: number): number[] => [a, b, c, a, c, d]
  const triangles = [
    ...quad(0, 1, 5, 4),
    ...quad(1, 2, 6, 5),
    ...quad(2, 3, 7, 6),
    ...quad(8, 9, 13, 12),
    ...quad(9, 10, 14, 13),
    ...quad(10, 11, 15, 14),
    7, 11, 15
  ]
  return meshFixture(points, triangles)
}

const hairpinBones: BoneInput[] = [
  { name: 'left', ax: 0.3, ay: -0.3, bx: 0.5, by: -0.3 },
  { name: 'right', ax: 1.2, ay: 0.55, bx: 1.6, by: 0.55 }
]

function weightSnapshot(mesh: AuthoringAttachment): Array<Array<{ bone: string; weight: number }>> {
  return mesh.vertices.map((vertex) => vertex.weights.map((entry) => ({ ...entry })))
}

function expectWeightsClose(
  actual: Array<Array<{ bone: string; weight: number }>>,
  expected: Array<Array<{ bone: string; weight: number }>>
): void {
  expect(actual.length).toBe(expected.length)
  for (let i = 0; i < expected.length; i++) {
    expect(actual[i].map((entry) => entry.bone)).toEqual(expected[i].map((entry) => entry.bone))
    expect(actual[i].length).toBe(expected[i].length)
    for (let k = 0; k < expected[i].length; k++) {
      expect(actual[i][k].weight).toBeCloseTo(expected[i][k].weight, 4)
    }
  }
}

describe('自动权重：WASM 与 JS 参考实现对拍', () => {
  it('三种口径在发夹网格上逐顶点一致（含 touched 计数）', () => {
    bindWasmEngine(instance)
    expect(getAutoWeightKernel()).not.toBeNull()
    for (const method of ['heat', 'geodesic', 'distance'] as const) {
      const reference = hairpinFixture()
      const jsTouched = autoWeightsInJavaScript(reference.doc, reference.samples, hairpinBones, { method })
      const actual = hairpinFixture()
      const wasmTouched = autoWeights(actual.doc, actual.samples, hairpinBones, { method })
      expect(wasmTouched, method).toBe(jsTouched)
      expect(wasmTouched, method).toBeGreaterThan(0)
      expectWeightsClose(weightSnapshot(actual.mesh), weightSnapshot(reference.mesh))
      // 再算一次应该没有变化
      expect(autoWeights(actual.doc, actual.samples, hairpinBones, { method }), method).toBe(0)
    }
  })

  it('maxBones / falloff / 零长度骨骼与 JS 一致', () => {
    bindWasmEngine(instance)
    const many: BoneInput[] = Array.from({ length: 8 }, (_, index) => ({
      name: `b${index}`,
      ax: index * 0.4,
      ay: 0.6,
      bx: index * 0.4 + 0.2,
      by: 0.6
    }))
    const zero: BoneInput[] = [{ name: 'dot', ax: 0.6, ay: 0.05, bx: 0.6, by: 0.05 }]
    for (const bones of [many, zero]) {
      for (const method of ['heat', 'geodesic', 'distance'] as const) {
        const reference = hairpinFixture()
        autoWeightsInJavaScript(reference.doc, reference.samples, bones, {
          method,
          falloff: -3,
          maxBones: 99
        })
        const actual = hairpinFixture()
        autoWeights(actual.doc, actual.samples, bones, { method, falloff: -3, maxBones: 99 })
        expectWeightsClose(weightSnapshot(actual.mesh), weightSnapshot(reference.mesh))
        for (const vertex of actual.mesh.vertices) {
          expect(vertex.weights.length).toBeLessThanOrEqual(4)
          expect(vertex.weights.reduce((sum, entry) => sum + entry.weight, 0)).toBeCloseTo(1, 5)
        }
      }
    }
  })

  it('热扩散超预算：降级回调内容、顺序与结果同 JS 一致', () => {
    bindWasmEngine(instance)
    const run = (impl: typeof autoWeights) => {
      const fixture = hairpinFixture()
      const seen: Array<{ slot: string; attachment: string; vertices: number; triangles: number }> = []
      const touched = impl(fixture.doc, fixture.samples, hairpinBones, {
        method: 'heat',
        heatBudget: 0,
        onDegrade: (info) => seen.push(info)
      })
      return { touched, seen, weights: weightSnapshot(fixture.mesh) }
    }
    const reference = run(autoWeightsInJavaScript)
    const actual = run(autoWeights)
    expect(actual.touched).toBe(reference.touched)
    expect(actual.seen).toEqual(reference.seen)
    expect(reference.seen).toHaveLength(1)
    expectWeightsClose(actual.weights, reference.weights)
  })

  it('样本指向不存在的附件 / 越界顶点：跳过且不写坏网格', () => {
    bindWasmEngine(instance)
    for (const method of ['heat', 'geodesic', 'distance'] as const) {
      const ghost = (): VertexSample[] => [{ slot: 's', attachment: 'nope', vertex: 0, x: 0, y: 0 }]
      const overflow = (): VertexSample[] => [{ slot: 's', attachment: 'a', vertex: 999, x: 0, y: 0 }]
      for (const samplesOf of [ghost, overflow]) {
        const run = (impl: typeof autoWeights) => {
          const fixture = meshFixture(
            [
              { x: 0, y: 0 },
              { x: 1, y: 0 },
              { x: 1, y: 1 }
            ],
            [0, 1, 2]
          )
          return {
            touched: impl(fixture.doc, samplesOf(), hairpinBones, { method }),
            weights: weightSnapshot(fixture.mesh)
          }
        }
        const reference = run(autoWeightsInJavaScript)
        const actual = run(autoWeights)
        expect(actual.touched, method).toBe(reference.touched)
        expect(actual.touched, method).toBe(0)
        expect(actual.weights, method).toEqual(reference.weights)
      }
    }
  })

  it('没有骨骼或没有样本时返回 0；reset 后回退 JS 仍可用', () => {
    const fixture = hairpinFixture()
    bindWasmEngine(instance)
    expect(autoWeights(fixture.doc, fixture.samples, [])).toBe(0)
    expect(autoWeights(fixture.doc, [], hairpinBones)).toBe(0)
    expect(fixture.mesh.vertices.every((vertex) => vertex.weights.length === 0)).toBe(true)

    resetWasmEngine()
    expect(getAutoWeightKernel()).toBeNull()
    const fallback = hairpinFixture()
    const touched = autoWeights(fallback.doc, fallback.samples, hairpinBones, { method: 'heat' })
    expect(touched).toBeGreaterThan(0)
    const reference = hairpinFixture()
    autoWeightsInJavaScript(reference.doc, reference.samples, hairpinBones, { method: 'heat' })
    expect(weightSnapshot(fallback.mesh)).toEqual(weightSnapshot(reference.mesh))
  })

  it('单顶点无三角形网格与内核失败回退', () => {
    bindWasmEngine(instance)
    for (const method of ['heat', 'geodesic', 'distance'] as const) {
      const run = (impl: typeof autoWeights) => {
        const fixture = meshFixture([{ x: 0, y: 0 }], [])
        fixture.mesh.bones = ['left']
        const touched = impl(fixture.doc, fixture.samples, hairpinBones, { method })
        return { touched, weights: weightSnapshot(fixture.mesh) }
      }
      const reference = run(autoWeightsInJavaScript)
      const actual = run(autoWeights)
      expect(actual.touched, method).toBe(reference.touched)
      expectWeightsClose(actual.weights, reference.weights)
    }
    setAutoWeightKernel(() => null)
    const fallback = hairpinFixture()
    expect(autoWeights(fallback.doc, fallback.samples, hairpinBones, { method: 'heat' })).toBeGreaterThan(0)
    const reference = hairpinFixture()
    autoWeightsInJavaScript(reference.doc, reference.samples, hairpinBones, { method: 'heat' })
    expect(weightSnapshot(fallback.mesh)).toEqual(weightSnapshot(reference.mesh))
  })
})

describe('权重编译打包：WASM 与 JS 参考实现对拍', () => {
  function weightedDocument(): EditorDocument {
    const doc = createEmptyDocument('compile-w')
    doc.bones = [
      createAuthoringBone({ name: 'root', length: 30 }),
      createAuthoringBone({
        name: 'arm',
        parent: 'root',
        localPosition: { x: 10, y: 4 },
        rotation: 30,
        length: 25
      }),
      createAuthoringBone({
        name: 'hand',
        parent: 'arm',
        localPosition: { x: 20, y: -3 },
        rotation: -45,
        localScale: { x: 1.2, y: 0.8 },
        length: 15
      }),
      createAuthoringBone({ name: 'extra', parent: 'root', localPosition: { x: -8, y: 6 }, length: 10 })
    ]
    doc.slots = [createAuthoringSlot({ name: 's', bone: 'root', attachment: 'a' })]
    const attachment = createAuthoringAttachment({
      name: 'a',
      type: 'mesh',
      position: { x: 3, y: -2 },
      rotation: 25,
      scale: { x: 1.5, y: 0.8 },
      vertices: [
        {
          x: 1,
          y: 2,
          weights: [
            { bone: 'root', weight: 0.2 },
            { bone: 'arm', weight: 0.3 },
            { bone: 'hand', weight: 0.1 },
            { bone: 'extra', weight: 0.05 },
            { bone: 'root', weight: 0.2 }
          ]
        },
        // 体顶点没有权重：回退到插槽骨骼
        { x: -2, y: 3, weights: [] },
        {
          x: 4,
          y: -1,
          weights: [
            { bone: 'arm', weight: 0.7 },
            { bone: 'hand', weight: 0.3 },
            { bone: 'ghost', weight: 0.5 }
          ]
        },
        {
          x: 0,
          y: 0,
          weights: [
            { bone: 'arm', weight: 0.5 },
            { bone: 'hand', weight: 0.5 }
          ]
        }
      ],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      triangles: [0, 1, 2, 0, 2, 3],
      edges: [0, 1, 2, 3],
      hull: 4
    })
    doc.skins = [{ name: 'default', slots: [{ slot: 's', attachments: [attachment] }] }]
    return doc
  }

  function weightsOf(doc: EditorDocument) {
    const { asset } = compileDocument(doc)
    return asset.skins[0].slots[0].attachments[0].weights
  }

  it('top-4 归并、归一化与 bindpose 局部坐标逐项一致', () => {
    resetWasmEngine()
    const reference = weightsOf(weightedDocument())
    bindWasmEngine(instance)
    const actual = weightsOf(weightedDocument())
    expect(actual.length).toBe(reference.length)
    expect(actual.length).toBe(4)
    for (let i = 0; i < reference.length; i++) {
      const a = actual[i]
      const b = reference[i]
      expect(a.b0).toBe(b.b0)
      expect(a.b1).toBe(b.b1)
      expect(a.b2).toBe(b.b2)
      expect(a.b3).toBe(b.b3)
      expect(a.lx0).toBeCloseTo(b.lx0, 6)
      expect(a.ly0).toBeCloseTo(b.ly0, 6)
      expect(a.lx1).toBeCloseTo(b.lx1, 6)
      expect(a.ly1).toBeCloseTo(b.ly1, 6)
      expect(a.lx2).toBeCloseTo(b.lx2, 6)
      expect(a.ly2).toBeCloseTo(b.ly2, 6)
      expect(a.lx3).toBeCloseTo(b.lx3, 6)
      expect(a.ly3).toBeCloseTo(b.ly3, 6)
      expect(a.w0).toBeCloseTo(b.w0, 6)
      expect(a.w1).toBeCloseTo(b.w1, 6)
      expect(a.w2).toBeCloseTo(b.w2, 6)
      expect(a.w3).toBeCloseTo(b.w3, 6)
    }
    // 空权重顶点回退到插槽骨骼 root，权重为 1
    expect(actual[1].b0).toBe(0)
    expect(actual[1].w0).toBeCloseTo(1, 6)
  })

  it('reset 后回退 JS 实现，输出与之前一致', () => {
    bindWasmEngine(instance)
    const wasm = weightsOf(weightedDocument())
    resetWasmEngine()
    const fallback = weightsOf(weightedDocument())
    for (let i = 0; i < fallback.length; i++) {
      expect(fallback[i].b0).toBe(wasm[i].b0)
      expect(fallback[i].w0).toBeCloseTo(wasm[i].w0, 6)
      expect(fallback[i].lx0).toBeCloseTo(wasm[i].lx0, 6)
    }
  })
})
