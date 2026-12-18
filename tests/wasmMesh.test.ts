import { readFile } from 'node:fs/promises'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { bindWasmEngine, resetWasmEngine } from '@editor/wasmEngine'
import { MeshBuilder } from '@core/skin/meshBuilder'
import type { MeshBuildResult } from '@core/skin/meshBuilder'
import { Skeleton } from '@core/model/skeleton'
import { buildRuntimeMaps } from '@core/model/asset'
import type { RuntimeAsset } from '@core/model/asset'
import { AttachmentType, BlendMode, createAttachmentData } from '@core/model/types'
import type { AttachmentData, BoneData, SkinData, SlotData, VertexWeight } from '@core/model/types'
import { compileDocument } from '@core/codec/compile'
import { createSampleDocument } from '@core/sample'
import { SkeletonView } from '@render/skeletonView'
import { TextureStore } from '@render/material'
import { asset, bone, mesh, region, skin, slot, weight } from './fixtures'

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

function build(runtime: RuntimeAsset, configure?: (skeleton: Skeleton, builder: MeshBuilder) => void): {
  result: MeshBuildResult
  builder: MeshBuilder
  skeleton: Skeleton
} {
  const skeleton = new Skeleton(runtime)
  const builder = new MeshBuilder(runtime)
  configure?.(skeleton, builder)
  skeleton.updateFk(0)
  const result = builder.build(skeleton)
  return { result, builder, skeleton }
}

function expectCloseArray(actual: ArrayLike<number>, expected: ArrayLike<number>, digits = 4): void {
  expect(actual.length).toBe(expected.length)
  for (let i = 0; i < actual.length; i++) expect(actual[i]).toBeCloseTo(expected[i], digits)
}

function expectResultsMatch(actual: MeshBuildResult, expected: MeshBuildResult): void {
  expect(actual.vertexCount).toBe(expected.vertexCount)
  const count = expected.vertexCount
  expectCloseArray(actual.positions.subarray(0, count * 2), expected.positions.subarray(0, count * 2), 4)
  expectCloseArray(actual.uvs.subarray(0, count * 2), expected.uvs.subarray(0, count * 2), 5)
  expectCloseArray(actual.colors.subarray(0, count * 4), expected.colors.subarray(0, count * 4), 5)
  expect(Array.from(actual.sourceSlot.subarray(0, count))).toEqual(
    Array.from(expected.sourceSlot.subarray(0, count))
  )
  expect(Array.from(actual.sourceVertex.subarray(0, count))).toEqual(
    Array.from(expected.sourceVertex.subarray(0, count))
  )
  expect(Array.from(actual.vertexClip.subarray(0, count))).toEqual(
    Array.from(expected.vertexClip.subarray(0, count))
  )
  expect(actual.groups.length).toBe(expected.groups.length)
  for (let i = 0; i < expected.groups.length; i++) {
    const a = actual.groups[i]
    const b = expected.groups[i]
    expect(a.materialIndex).toBe(b.materialIndex)
    expect(a.blendMode).toBe(b.blendMode)
    expect(a.indexCount).toBe(b.indexCount)
    expect(a.color.r).toBeCloseTo(b.color.r, 5)
    expect(a.color.g).toBeCloseTo(b.color.g, 5)
    expect(a.color.b).toBeCloseTo(b.color.b, 5)
    expect(a.color.a).toBeCloseTo(b.color.a, 5)
    expect(Array.from(a.indices.subarray(0, a.indexCount))).toEqual(
      Array.from(b.indices.subarray(0, b.indexCount))
    )
  }
  expect(actual.bounds.minX).toBeCloseTo(expected.bounds.minX, 4)
  expect(actual.bounds.minY).toBeCloseTo(expected.bounds.minY, 4)
  expect(actual.bounds.maxX).toBeCloseTo(expected.bounds.maxX, 4)
  expect(actual.bounds.maxY).toBeCloseTo(expected.bounds.maxY, 4)
  expect(actual.nestAnchors).toEqual(expected.nestAnchors)
  expect(actual.clipPolygons.length).toBe(expected.clipPolygons.length)
  for (let i = 0; i < expected.clipPolygons.length; i++) {
    const a = actual.clipPolygons[i]
    const b = expected.clipPolygons[i]
    expect(a.endSlotIndex).toBe(b.endSlotIndex)
    expect(a.inverse).toBe(b.inverse)
    expect(a.convex).toBe(b.convex)
    expectCloseArray(a.points, b.points, 4)
    expect(a.pieces.length).toBe(b.pieces.length)
    for (let p = 0; p < b.pieces.length; p++) expectCloseArray(a.pieces[p], b.pieces[p], 4)
  }
}

function compareScenes(
  runtime: RuntimeAsset,
  configure?: (skeleton: Skeleton, builder: MeshBuilder) => void
): { js: ReturnType<typeof build>; wasm: ReturnType<typeof build> } {
  resetWasmEngine()
  const js = build(runtime, configure)
  bindWasmEngine(instance)
  const wasm = build(runtime, configure)
  expectResultsMatch(wasm.result, js.result)
  expect(wasm.builder.lastBuildHadWeightedMesh).toBe(js.builder.lastBuildHadWeightedMesh)
  return { js, wasm }
}

function clipping(
  name: string,
  points: number[],
  options?: { endSlot?: string; inverse?: boolean; convex?: boolean; weights?: VertexWeight[]; ffdInBoneSpace?: boolean }
): AttachmentData {
  return createAttachmentData({
    name,
    type: AttachmentType.Clipping,
    vertices: Float32Array.from(points),
    hull: Math.floor(points.length / 2),
    clipEndSlot: options?.endSlot ?? '',
    clipInverse: options?.inverse ?? false,
    clipConvex: options?.convex ?? false,
    weights: options?.weights ?? [],
    ffdInBoneSpace: options?.ffdInBoneSpace ?? false
  })
}

describe('WASM MeshBuilder', () => {
  it('Region: four corners, UV flip, groups, drawOrder and slot colors match JS', () => {
    const runtime = asset(
      [bone('root', -1, 10, -4, 15, 10)],
      [
        slot('a', 0, { color: { r: 0.5, g: 0.75, b: 1, a: 0.8 }, setupAttachment: 'ra' }),
        slot('b', 0, { blendMode: BlendMode.Additive, setupAttachment: 'rb' }),
        slot('c', 0, { setupAttachment: 'rc' })
      ],
      [
        skin('default', [
          { slotName: 'a', attachments: [region('ra', 'texA', 10, 20, { x: 3, y: -2 })] },
          { slotName: 'b', attachments: [region('rb', 'texB', 4, 6)] },
          { slotName: 'c', attachments: [region('rc', 'texA', 8, 8)] }
        ])
      ],
      { textures: ['texA', 'texB'] }
    )
    compareScenes(runtime, (skeleton, builder) => {
      skeleton.drawOrder.set([2, 0, 1])
      builder.tint = { r: 0.9, g: 0.8, b: 0.7, a: 0.6 }
    })
  })

  it('weighted meshes: 50/50, zero-weight, relative normalization, FFD bindpose and bone-space', () => {
    const mixed: VertexWeight[] = [
      {
        b0: 0,
        b1: 1,
        b2: 0,
        b3: 0,
        lx0: 0,
        ly0: 0,
        lx1: 0,
        ly1: 0,
        lx2: 0,
        ly2: 0,
        lx3: 0,
        ly3: 0,
        w0: 0.4,
        w1: 0.6,
        w2: 0,
        w3: 0
      },
      {
        b0: 0,
        b1: 1,
        b2: 0,
        b3: 0,
        lx0: 2,
        ly0: 3,
        lx1: 4,
        ly1: -1,
        lx2: 0,
        ly2: 0,
        lx3: 0,
        ly3: 0,
        w0: 0.8,
        w1: 0,
        w2: 0,
        w3: 0
      },
      {
        b0: 0,
        b1: 1,
        b2: 0,
        b3: 0,
        lx0: 0,
        ly0: 0,
        lx1: 0,
        ly1: 0,
        lx2: 0,
        ly2: 0,
        lx3: 0,
        ly3: 0,
        w0: 0,
        w1: 0,
        w2: 0,
        w3: 0
      },
      {
        b0: 0,
        b1: 1,
        b2: 0,
        b3: 0,
        lx0: 1,
        ly0: 1,
        lx1: 3,
        ly1: 2,
        lx2: 0,
        ly2: 0,
        lx3: 0,
        ly3: 0,
        w0: 0.5,
        w1: 0.5,
        w2: 0,
        w3: 0
      }
    ]
    const runtime = asset(
      [bone('root', -1, 0, 0, 30), bone('child', 0, 10, 4, -20)],
      [slot('s', 0, { setupAttachment: 'm' }), slot('s2', 0, { setupAttachment: 'm2' })],
      [
        skin('default', [
          {
            slotName: 's',
            attachments: [
              mesh('m', 'tex', [0, 0, 10, 0, 10, 10, 0, 10], [0, 1, 2, 0, 2, 3], mixed, {
                ffdInBoneSpace: false
              })
            ]
          },
          {
            slotName: 's2',
            attachments: [
              mesh('m2', 'tex', [0, 0, 5, 5], [0, 1], [weight(0, 1, 0, 0), weight(1, 1, 0, 0)], {
                ffdInBoneSpace: true
              })
            ]
          }
        ])
      ]
    )
    compareScenes(runtime, (skeleton) => {
      skeleton.deformOffsets[0] = [1, 2, -1, 3, 0, 0, 2, -2]
      skeleton.deformOffsetBase[0] = 0
      skeleton.deformOffsets[1] = [5, 0, 0, -4]
      skeleton.deformOffsetBase[1] = 0
    })
  })

  it('meshes without triangles still emit vertices and no indices', () => {
    const runtime = asset(
      [bone('root', -1)],
      [slot('s', 0, { setupAttachment: 'm' })],
      [skin('default', [{ slotName: 's', attachments: [mesh('m', 'tex', [0, 0, 1, 1], [], [])] }])]
    )
    compareScenes(runtime)
  })

  it('clipping: convex, concave and inverse masks match JS including generated vertices', () => {
    const body = (): AttachmentData => region('body', 'tex', 100, 100)
    const convexRuntime = asset(
      [bone('root', -1)],
      [
        slot('mask', 0, { setupAttachment: 'mask' }),
        slot('body', 0, { setupAttachment: 'body' })
      ],
      [
        skin('default', [
          { slotName: 'mask', attachments: [clipping('mask', [-25, -25, 25, -25, 25, 25, -25, 25])] },
          { slotName: 'body', attachments: [body()] }
        ])
      ]
    )
    compareScenes(convexRuntime)

    const concaveRuntime = asset(
      [bone('root', -1)],
      [
        slot('mask', 0, { setupAttachment: 'mask' }),
        slot('body', 0, { setupAttachment: 'body' })
      ],
      [
        skin('default', [
          {
            slotName: 'mask',
            attachments: [clipping('mask', [0, 0, 80, 0, 80, 30, 30, 30, 30, 80, 0, 80])]
          },
          { slotName: 'body', attachments: [body()] }
        ])
      ]
    )
    compareScenes(concaveRuntime)

    const inverseRuntime = asset(
      [bone('root', -1)],
      [
        slot('mask', 0, { setupAttachment: 'mask' }),
        slot('body', 0, { setupAttachment: 'body' })
      ],
      [
        skin('default', [
          {
            slotName: 'mask',
            attachments: [clipping('mask', [-25, -25, 25, -25, 25, 25, -25, 25], { inverse: true })]
          },
          { slotName: 'body', attachments: [body()] }
        ])
      ]
    )
    compareScenes(inverseRuntime)
  })

  it('clipping end slot and FFD on mask control points match JS', () => {
    const runtime = asset(
      [bone('root', -1)],
      [
        slot('before', 0, { setupAttachment: 'before' }),
        slot('mask', 0, { setupAttachment: 'mask' }),
        slot('body', 0, { setupAttachment: 'body' }),
        slot('after', 0, { setupAttachment: 'after' })
      ],
      [
        skin('default', [
          { slotName: 'before', attachments: [region('before', 'tex', 100, 100)] },
          {
            slotName: 'mask',
            attachments: [clipping('mask', [-25, -25, 25, -25, 25, 25, -25, 25], { endSlot: 'after' })]
          },
          { slotName: 'body', attachments: [region('body', 'tex', 100, 100)] },
          { slotName: 'after', attachments: [region('after', 'tex', 100, 100)] }
        ])
      ]
    )
    compareScenes(runtime, (skeleton) => {
      skeleton.deformOffsets[1] = [10, 0, 0, 0, 0, 0, 0, 0]
      skeleton.deformOffsetBase[1] = 0
    })
  })

  it('linkedmesh overrides, isolateSlot/isolateDisplay and mask isolation match JS', () => {
    const linked = createAttachmentData({
      name: 'linked',
      type: AttachmentType.LinkedMesh,
      linkedMeshAttachment: 'parent',
      textureName: 'texB',
      color: { r: 1, g: 0.5, b: 0.25, a: 0.75 },
      position: { x: 4, y: -3 }
    })
    const runtime = asset(
      [bone('root', -1, 1, 2, 30)],
      [
        slot('mask', 0, { setupAttachment: 'mask' }),
        slot('body', 0, { setupAttachment: 'linked' })
      ],
      [
        skin('default', [
          { slotName: 'mask', attachments: [clipping('mask', [-20, -20, 20, -20, 20, 20, -20, 20])] },
          {
            slotName: 'body',
            attachments: [region('parent', 'texA', 30, 20), linked]
          }
        ])
      ],
      { textures: ['texA', 'texB'] }
    )
    compareScenes(runtime, (skeleton) => {
      skeleton.slotDisplayIndex[1] = 1
    })
    compareScenes(runtime, (skeleton, builder) => {
      skeleton.slotDisplayIndex[1] = 1
      builder.isolateSlot = 1
      builder.isolateDisplay = 1
    })
  })

  it('armature attachments produce nest anchors matching JS', () => {
    const armature = (name: string, sub: string): AttachmentData =>
      createAttachmentData({
        name,
        type: AttachmentType.Armature,
        subArmature: sub
      })
    const runtime = asset(
      [bone('root', -1)],
      [
        slot('a', 0, { setupAttachment: 'a_arm' }),
        slot('mid', 0, { setupAttachment: 'mid' }),
        slot('b', 0, { setupAttachment: 'b_arm' })
      ],
      [
        skin('default', [
          { slotName: 'a', attachments: [armature('a_arm', 'knife')] },
          { slotName: 'mid', attachments: [region('mid', 'tex', 2, 2)] },
          { slotName: 'b', attachments: [armature('b_arm', 'sword')] }
        ])
      ]
    )
    compareScenes(runtime, (skeleton) => {
      skeleton.drawOrder.set([2, 1, 0])
    })
  })

  it('reuses output views and grows buffers correctly', () => {
    const attachments: AttachmentData[] = Array.from({ length: 80 }, (_, i) =>
      region(`r${i}`, 'tex', 2, 2, { x: i, y: -i })
    )
    const slots = attachments.map((_, i) => slot(`s${i}`, 0, { setupAttachment: `r${i}` }))
    const runtime = asset(
      [bone('root', -1)],
      slots,
      [skin('default', slots.map((s, i) => ({ slotName: s.name, attachments: [attachments[i]] })))],
      { textures: ['tex'] }
    )

    resetWasmEngine()
    const jsSkeleton1 = new Skeleton(runtime)
    const jsBuilder1 = new MeshBuilder(runtime)
    for (let i = 1; i < slots.length; i++) jsSkeleton1.slotVisible[i] = 0
    const jsFirst = jsBuilder1.build(jsSkeleton1)
    const jsSkeleton2 = new Skeleton(runtime)
    const jsBuilder2 = new MeshBuilder(runtime)
    const jsGrown = jsBuilder2.build(jsSkeleton2)

    bindWasmEngine(instance)
    const skeleton = new Skeleton(runtime)
    const builder = new MeshBuilder(runtime)
    for (let i = 1; i < slots.length; i++) skeleton.slotVisible[i] = 0
    const first = builder.build(skeleton)
    const positionsRef = first.positions
    const firstLength = positionsRef.length
    const second = builder.build(skeleton)
    expect(second.positions).toBe(positionsRef)
    expectResultsMatch(second, jsFirst)
    // 320 vertices exceeds initial capacity 256 -> grows; referenced view is replaced.
    for (let i = 0; i < slots.length; i++) skeleton.slotVisible[i] = 1
    const grown = builder.build(skeleton)
    expect(grown).toBe(second)
    expect(grown.positions.length).toBeGreaterThan(firstLength)
    expectResultsMatch(grown, jsGrown)
  })

  it('SkeletonView consumes shared WASM index slices, skips unchanged uploads and disposes cleanly', () => {
    resetWasmEngine()
    const runtime = compileDocument(createSampleDocument()).asset
    bindWasmEngine(instance)
    const skeleton = new Skeleton(runtime)
    skeleton.applyRuntimeMaps(buildRuntimeMaps(runtime, ''))
    skeleton.updateFk(0)
    const view = new SkeletonView(runtime, new TextureStore(), '')
    try {
      const first = view.update(skeleton)
      expect(first?.vertexCount ?? 0).toBeGreaterThan(0)
      expect(typeof first?.indexRevision).toBe('number')
      const revision = first!.indexRevision
      // Rebuilding with identical pose/topology keeps the index revision, so no index upload is needed.
      view.markDirty()
      const second = view.update(skeleton)
      expect(second?.indexRevision).toBe(revision)
      // Swapping draw order changes index order/group layout and bumps the revision.
      skeleton.drawOrder.set(Array.from(skeleton.drawOrder).reverse())
      skeleton.updateFk(0)
      view.markDirty()
      const third = view.update(skeleton)
      expect(third?.indexRevision).not.toBe(revision)
      expect(third?.groups.length).toBeGreaterThan(0)
    } finally {
      view.destroy()
    }
  })

  it('skin switching recreates the WASM scene and reset restores JS fallback', () => {
    const runtime = asset(
      [bone('root', -1)],
      [slot('s', 0, { setupAttachment: 'a' })],
      [
        skin('default', [
          {
            slotName: 's',
            attachments: [region('a', 'tex', 2, 2), region('b', 'tex', 6, 4)]
          }
        ]),
        skin('alt', [
          {
            slotName: 's',
            attachments: [region('a', 'tex', 3, 3)]
          }
        ])
      ],
      { textures: ['tex'] }
    )

    resetWasmEngine()
    const jsDefault = build(runtime, (skeleton) => {
      skeleton.slotDisplayIndex[0] = 1
    })
    const jsAlt = build(runtime, (skeleton, builder) => {
      builder.setSkin('alt')
      skeleton.applyRuntimeMaps(buildRuntimeMaps(runtime, 'alt'))
    })

    bindWasmEngine(instance)
    const wasm = build(runtime, (skeleton) => {
      skeleton.slotDisplayIndex[0] = 1
    })
    expectResultsMatch(wasm.result, jsDefault.result)
    // Snapshot before reusing the shared result object.
    const switchedToAlt = (() => {
      wasm.builder.setSkin('alt')
      wasm.skeleton.applyRuntimeMaps(buildRuntimeMaps(runtime, 'alt'))
      wasm.skeleton.updateFk(0)
      return wasm.builder.build(wasm.skeleton)
    })()
    expectResultsMatch(switchedToAlt, jsAlt.result)
    wasm.builder.dispose()

    resetWasmEngine()
    const fallback = build(runtime)
    expect(fallback.builder.currentSkin).toBe('')
    expect(fallback.result.vertexCount).toBe(4)
  })
})
