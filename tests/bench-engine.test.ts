import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bindWasmEngine, resetWasmEngine } from '@editor/wasmEngine'
import { autoWeights } from '@editor/commands/authoringCommands'
import type { AutoWeightMethod, VertexSample } from '@editor/commands/authoringCommands'
import { MeshBuilder } from '@core/skin/meshBuilder'
import { Skeleton } from '@core/model/skeleton'
import { buildAutoMesh } from '@core/mesh/autoMesh'
import type { AlphaMask, AutoMeshParams } from '@core/mesh/autoMesh'
import { compileDocument } from '@core/codec/compile'
import {
  createAuthoringAttachment,
  createAuthoringBone,
  createAuthoringSlot,
  createEmptyDocument
} from '@core/model/authoring'
import type { AuthoringAttachment, EditorDocument } from '@core/model/authoring'
import type { VertexWeight } from '@core/model/types'
import { asset, bone, mesh as meshData, skin, slot } from './fixtures'

/**
 * WASM / JS 热路径基准（手动运行：`npm run bench:engine`）。
 *
 * 默认跳过，不占普通单测（`BENCH=1` 才执行）；每个项目都走“同一入口函数”的
 * JS fallback 与 WASM 两条路径对比，数字反映真实分发路径的开销。
 */

interface Task {
  run(): void
  dispose(): void
}

interface BenchRow {
  name: string
  iterations: number
  jsMs: number
  wasmMs: number
  detail?: string
}

function measure(iterations: number, task: Task): number {
  try {
    for (let i = 0; i < 3; i++) task.run()
    const start = performance.now()
    for (let i = 0; i < iterations; i++) task.run()
    return performance.now() - start
  } finally {
    task.dispose()
  }
}

function compare(name: string, iterations: number, makeTask: () => Task, detail?: string): BenchRow {
  resetWasmEngine()
  const jsMs = measure(iterations, makeTask())
  bindWasmEngine(instance)
  const wasmMs = measure(iterations, makeTask())
  resetWasmEngine()
  return { name, iterations, jsMs, wasmMs, detail }
}

function printRows(rows: BenchRow[]): void {
  console.log('\n[bench] JS vs WASM（总耗时；每次平均）')
  for (const row of rows) {
    const speedup = row.wasmMs > 0 ? row.jsMs / row.wasmMs : 0
    console.log(
      `  ${row.name.padEnd(26)} JS ${row.jsMs.toFixed(2).padStart(9)}ms  WASM ${row.wasmMs
        .toFixed(2)
        .padStart(9)}ms  ×${speedup.toFixed(2).padStart(5)}  (${(
        row.jsMs / row.iterations
      ).toFixed(3)}ms / ${(row.wasmMs / row.iterations).toFixed(3)}ms per op${
        row.detail ? `, ${row.detail}` : ''
      })`
    )
  }
  console.log('')
}

let instance: WebAssembly.Instance

beforeAll(async () => {
  const loaded = await WebAssembly.instantiate(
    await readFile(new URL('../src/generated/hao2d_engine.wasm', import.meta.url))
  )
  instance = loaded.instance
})

afterAll(() => {
  resetWasmEngine()
})

/** 网格生成：n×n 个单元的规则网格，返回顶点 / 三角形 / (u,v) */
function grid(n: number): { points: Array<{ x: number; y: number }>; triangles: number[] } {
  const points: Array<{ x: number; y: number }> = []
  for (let y = 0; y <= n; y++) {
    for (let x = 0; x <= n; x++) points.push({ x: (x / n) * 100, y: (y / n) * 100 })
  }
  const triangles: number[] = []
  const at = (x: number, y: number): number => y * (n + 1) + x
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const a = at(x, y)
      const b = at(x + 1, y)
      const c = at(x + 1, y + 1)
      const d = at(x, y + 1)
      triangles.push(a, b, c, a, c, d)
    }
  }
  return { points, triangles }
}

/** 两骨网格运行期资产（直连 fixtures，避开编译路径） */
function meshRuntime(n: number, twoBones: boolean): ReturnType<typeof asset> {
  const { points, triangles } = grid(n)
  const vertices = points.flatMap((point) => [point.x, point.y])
  const weights: VertexWeight[] = points.map((point, index) => {
    const w0 = index % 2 === 0 ? 0.75 : 0.25
    const w1 = 1 - w0
    return {
      b0: 0,
      b1: twoBones ? 1 : 0,
      b2: 0,
      b3: 0,
      lx0: point.x,
      ly0: point.y,
      lx1: point.x,
      ly1: point.y,
      lx2: 0,
      ly2: 0,
      lx3: 0,
      ly3: 0,
      w0,
      w1: twoBones ? w1 : 0,
      w2: 0,
      w3: 0
    }
  })
  return asset(
    [bone('root', -1, 0, 0, 0, 10), bone('child', 0, 10, 0, 25, 10)],
    [slot('body', 0, { setupAttachment: 'grid' })],
    [skin('default', [{ slotName: 'body', attachments: [meshData('grid', 'tex', vertices, triangles, weights)] }])],
    { textures: ['tex'] }
  )
}

function benchFk(): BenchRow {
  const boneCount = 128
  const runtime = asset(
    Array.from({ length: boneCount }, (_, i) =>
      bone(`b${i}`, i - 1, i === 0 ? 0 : 1, 0, i === 0 ? 0 : 4, 10)
    ),
    [],
    [],
    { textures: [] }
  )
  return compare('FK / pose update', 2000, () => {
    const skeleton = new Skeleton(runtime)
    let tick = 0
    return {
      run() {
        skeleton.localRot[boneCount - 1] = (tick++ % 45) - 20
        skeleton.updateFk(0)
      },
      dispose() {
        skeleton.dispose()
      }
    }
  }, `${boneCount} bones`)
}

function benchMeshBuild(): BenchRow {
  const runtime = meshRuntime(32, true)
  const vertices = (33 * 33).toFixed(0)
  return compare('MeshBuilder.build', 200, () => {
    const skeleton = new Skeleton(runtime)
    skeleton.updateFk(0)
    const builder = new MeshBuilder(runtime, '')
    let tick = 0
    return {
      run() {
        skeleton.localRot[1] = (tick++ % 30) - 15
        skeleton.updateFk(0)
        builder.build(skeleton)
      },
      dispose() {
        builder.dispose()
        skeleton.dispose()
      }
    }
  }, `${vertices} weighted vertices`)
}

function makeAuthoringGridDoc(n: number): { doc: EditorDocument; attachment: AuthoringAttachment } {
  const { points, triangles } = grid(n)
  const doc = createEmptyDocument('bench')
  doc.bones = [
    createAuthoringBone({ name: 'root', length: 10 }),
    createAuthoringBone({ name: 'tip', parent: 'root', localPosition: { x: 20, y: 0 }, length: 10 })
  ]
  doc.slots = [createAuthoringSlot({ name: 'body', bone: 'root', attachment: 'grid' })]
  const attachment = createAuthoringAttachment({
    name: 'grid',
    type: 'mesh',
    image: 'grid.png',
    vertices: points.map((point, index) => ({
      x: point.x,
      y: point.y,
      weights: [
        { bone: 'root', weight: index % 2 === 0 ? 0.75 : 0.25 },
        { bone: 'tip', weight: index % 2 === 0 ? 0.25 : 0.75 }
      ]
    })),
    uvs: points.flatMap((point) => [point.x / 100, point.y / 100]),
    triangles,
    edges: [],
    hull: points.length
  })
  attachment.bones = ['root', 'tip']
  doc.skins = [{ name: 'default', slots: [{ slot: 'body', attachments: [attachment] }] }]
  doc.images = [{ name: 'grid.png', path: 'grid.png', width: 100, height: 100 }]
  return { doc, attachment }
}

function benchWeightPack(): BenchRow {
  const n = 32
  return compare('compileDocument (weight pack)', 20, () => {
    const { doc } = makeAuthoringGridDoc(n)
    return {
      run() {
        compileDocument(doc)
      },
      dispose() {
        // nothing owned outside the closure
      }
    }
  }, `${(n + 1) * (n + 1)} vertices`)
}

function autoWeightFixture(n: number): { doc: EditorDocument; mesh: AuthoringAttachment; samples: VertexSample[] } {
  const { points, triangles } = grid(n)
  const doc = createEmptyDocument('bench-auto-weights')
  doc.bones = [
    createAuthoringBone({ name: 'left', length: 20 }),
    createAuthoringBone({ name: 'right', length: 20 })
  ]
  doc.slots = [createAuthoringSlot({ name: 'body', bone: 'left', attachment: 'grid' })]
  const attachment = createAuthoringAttachment({
    name: 'grid',
    type: 'mesh',
    vertices: points.map((point) => ({ x: point.x / 10, y: point.y / 10, weights: [] })),
    uvs: points.flatMap((point) => [point.x / 100, point.y / 100]),
    triangles,
    edges: [],
    hull: points.length
  })
  doc.skins = [{ name: 'default', slots: [{ slot: 'body', attachments: [attachment] }] }]
  const samples: VertexSample[] = points.map((point, vertex) => ({
    slot: 'body',
    attachment: 'grid',
    vertex,
    x: point.x / 10,
    y: point.y / 10
  }))
  return { doc, mesh: attachment, samples }
}

function benchAutoWeights(): BenchRow {
  const n = 10
  const bones = [
    { name: 'left', ax: 0, ay: 0, bx: 0.2, by: 0 },
    { name: 'right', ax: 1, ay: 0, bx: 1.2, by: 0 }
  ]
  const methods: AutoWeightMethod[] = ['heat']
  return compare('autoWeights (heat)', 20, () => {
    const fixture = autoWeightFixture(n)
    fixture.mesh.bones = ['left', 'right']
    const { doc, mesh, samples } = fixture
    return {
      run() {
        for (const vertex of mesh.vertices) vertex.weights = []
        autoWeights(doc, samples, bones, { method: methods[0] })
      },
      dispose() {
        // fixture is local
      }
    }
  }, `${(n + 1) * (n + 1)} vertices, 2 bones`)
}

function benchAutoMesh(): BenchRow {
  const size = 160
  const alpha = new Uint8Array(size * size)
  const center = size / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - center + 0.5
      const dy = y - center + 0.5
      alpha[y * size + x] = dx * dx + dy * dy < 70 * 70 ? 255 : 0
    }
  }
  const mask: AlphaMask = { width: size, height: size, alpha }
  const params: AutoMeshParams = {
    size: { x: 12, y: 12 },
    uvRect: { u0: 0, v0: 0, u1: 1, v1: 1 },
    divisions: 10
  }
  return compare('buildAutoMesh', 10, () => ({
    run() {
      buildAutoMesh(mask, params)
    },
    dispose() {
      // shared mask/params
    }
  }), `${size}×${size} alpha mask, divisions 10`)
}

const benchDescribe = process.env.BENCH ? describe : describe.skip

benchDescribe('引擎热路径基准（WASM vs JS）', () => {
  it('records timings for FK, skinning, weight pack, auto weights and auto mesh', () => {
    const rows: BenchRow[] = [
      benchFk(),
      benchMeshBuild(),
      benchWeightPack(),
      benchAutoWeights(),
      benchAutoMesh()
    ]
    for (const row of rows) {
      expect(row.jsMs).toBeGreaterThan(0)
      expect(row.wasmMs).toBeGreaterThan(0)
    }
    printRows(rows)
  }, 120_000)
})
