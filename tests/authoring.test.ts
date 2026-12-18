import { beforeEach, describe, expect, it } from 'vitest'
import {
  applyCarry,
  baseBrushMode,
  beginCarry,
  blendCarriedPoint,
  brushModeFor,
  nearestSelectedRoot,
  weightTargetBoneFor,
  wrapDegrees
} from '@editor/tools/authoringTools'
import type { ToolHost } from '@editor/tools/authoringTools'
import { buildRuntime } from '@editor/runtime'
import { useProjectStore } from '@editor/store/projectStore'
import { trs } from '@core/math/matrix'
import { useSelectionStore } from '@editor/store/selectionStore'
import {
  createGridMesh,
  fitUvField,
  inCircle,
  isInteriorVertex,
  polygonUvs,
  refineAroundVertex,
  signedArea,
  triangulatePolygon
} from '@core/mesh/triangulate'
import { createAuthoringBone, createEmptyDocument } from '@core/model/authoring'
import type { AuthoringAnimData } from '@core/model/authoring'
import { Easing } from '@core/model/animation'
import {
  addImageDisplay,
  addWeightBone,
  autoWeights,
  convertMeshToRegion,
  convertRegionToMesh,
  createRegionFromImage,
  deleteAttachment,
  deleteMeshVertex,
  findAttachment,
  resolveAttachment,
  insertMeshVertex,
  brushFalloffStops,
  paintWeights,
  removeWeightBone,
  applyVertexWeight,
  setVertexWeight,
  toggleSlotDisplay,
  clearWeightClipboard,
  copyVertexWeights,
  countOverInfluenced,
  pasteVertexWeights,
  previewTrimWeights,
  swapWeightBones,
  trimVertexWeights,
  weightBonesOf,
  weightClipboardSize
} from '@editor/commands/authoringCommands'
import { parseDocument, serializeDocument } from '@core/codec/projectJson'
import { compileDocument } from '@core/codec/compile'
import { buildRuntimeMaps } from '@core/model/asset'
import { Skeleton } from '@core/model/skeleton'
import {
  ensureBoneAnim,
  keyBoneChannel,
  keyDeform,
  pruneEmptyTracks,
  removeBoneKeyframe,
  removeDeformKeyframe
} from '@editor/commands/animationCommands'
import { applyRename, checkRename } from '@editor/commands/authoringCommands'
import { createAuthoringAttachment, createAuthoringSlot } from '@core/model/authoring'

describe('栅格网格', () => {
  it('顶点 / 三角面数量符合 (n+1)^2 与 2n^2', () => {
    const grid = createGridMesh({ x: 1, y: 1 }, 4)
    expect(grid.vertices).toHaveLength(25)
    expect(grid.triangles).toHaveLength(4 * 4 * 2 * 3)
    expect(grid.uvs).toHaveLength(50)
  })

  it('uv 的 v 轴以底部为 0（与 Runtime 约定一致）', () => {
    const grid = createGridMesh({ x: 1, y: 2 }, 2)
    // 行 0 在最下方
    expect(grid.vertices[0].y).toBeCloseTo(-1, 5)
    expect(grid.uvs[1]).toBeCloseTo(0, 5)
    // 最后一行在最上方
    const last = grid.vertices.length - 1
    expect(grid.vertices[last].y).toBeCloseTo(1, 5)
    expect(grid.uvs[last * 2 + 1]).toBeCloseTo(1, 5)
  })

  it('顶点以原点为中心（可直接替换 Region 四边形）', () => {
    const grid = createGridMesh({ x: 4, y: 2 }, 1)
    const xs = grid.vertices.map((v) => v.x)
    expect(Math.min(...xs)).toBeCloseTo(-2, 5)
    expect(Math.max(...xs)).toBeCloseTo(2, 5)
  })
})

describe('三角化', () => {
  it('凸四边形切成 2 个三角形', () => {
    const square = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 }
    ]
    expect(triangulatePolygon(square)).toHaveLength(6)
  })

  it('凹多边形（L 形）切成 n-2 个三角形且总面积一致', () => {
    const shape = [
      { x: 0, y: 0 },
      { x: 2, y: 0 },
      { x: 2, y: 1 },
      { x: 1, y: 1 },
      { x: 1, y: 2 },
      { x: 0, y: 2 }
    ]
    const triangles = triangulatePolygon(shape)
    expect(triangles).toHaveLength((shape.length - 2) * 3)
    expect(triangleAreaSum(shape, triangles)).toBeCloseTo(Math.abs(signedArea(shape)), 5)
  })

  it('顺时针输入也能正确三角化', () => {
    const cw = [
      { x: 0, y: 0 },
      { x: 0, y: 1 },
      { x: 1, y: 1 },
      { x: 1, y: 0 }
    ]
    const triangles = triangulatePolygon(cw)
    expect(triangles).toHaveLength(6)
    expect(triangleAreaSum(cw, triangles)).toBeCloseTo(1, 5)
  })

  it('顶点不足或退化时安全返回', () => {
    expect(triangulatePolygon([])).toEqual([])
    expect(triangulatePolygon([{ x: 0, y: 0 }, { x: 1, y: 1 }])).toEqual([])
  })

  it('多边形 UV 按包围盒映射且 v 以底部为 0', () => {
    const uvs = polygonUvs([{ x: -5, y: -5 }, { x: 5, y: 5 }], { x: 10, y: 10 })
    expect(uvs).toEqual([0, 0, 1, 1])
  })
})

describe('Region 转网格', () => {
  const setup = () => {
    const doc = createEmptyDocument('t')
    doc.bones.push({ ...requireBone('root'), name: 'root' })
    createRegionFromImage(doc, { image: 'body.png', bone: 'root', width: 200, height: 100 })
    return doc
  }

  it('用图片创建 Region 附件：尺寸按 PPU 折算', () => {
    const doc = setup()
    expect(doc.slots).toHaveLength(1)
    const attachment = findAttachment(doc, doc.slots[0].name, doc.slots[0].attachment)
    expect(attachment?.size.x).toBeCloseTo(2, 5)
    expect(attachment?.size.y).toBeCloseTo(1, 5)
    expect(attachment?.uvs).toEqual([0, 0, 1, 0, 1, 1, 0, 1])
  })

  it('拖放落点写进附件位置，可以指定落到哪个皮肤', () => {
    const doc = createEmptyDocument('t')
    doc.bones.push({ ...requireBone('root'), name: 'root' })
    doc.skins.push({ name: 'skin1', slots: [] })

    const created = createRegionFromImage(doc, {
      image: 'body.png',
      bone: 'root',
      width: 200,
      height: 100,
      position: { x: 1.5, y: -2.25 },
      skin: 'skin1'
    })

    expect(created?.slot).toBe('body')
    const skinSlot = doc.skins.find((skin) => skin.name === 'skin1')?.slots.find((item) => item.slot === 'body')
    expect(skinSlot?.attachments[0].position).toEqual({ x: 1.5, y: -2.25 })
    // 指定皮肤后，default 里不该再留一份
    expect(doc.skins[0].slots).toHaveLength(0)
  })

  it('一个插槽可以挂多个 display，追加时切换显示到新加的那个', () => {
    const doc = setup()
    const slot = doc.slots[0]

    const added = addImageDisplay(doc, { image: 'head.png', slot: slot.name, width: 80, height: 80 })
    const skinSlot = doc.skins[0].slots.find((item) => item.slot === slot.name)

    expect(added?.attachment).toBe('head')
    expect(skinSlot?.attachments.map((item) => item.name)).toEqual(['body', 'head'])
    // 同时只显示一个：新加的 display 顶上
    expect(slot.attachment).toBe('head')

    // 重名自动加后缀，且仍然只多一个 display
    const again = addImageDisplay(doc, { image: 'head.png', slot: slot.name, width: 80, height: 80 })
    expect(again?.attachment).toBe('head_2')
    expect(slot.attachment).toBe('head_2')
    expect(skinSlot?.attachments).toHaveLength(3)
  })

  it('往不存在的插槽加 display 直接失败，不产生脏数据', () => {
    const doc = createEmptyDocument('t')
    expect(addImageDisplay(doc, { image: 'x.png', slot: 'nope', width: 10, height: 10 })).toBeNull()
    expect(doc.skins[0].slots).toHaveLength(0)
  })

  it('再点当前显示的 display 则隐藏（空串 = 一个都不显示），再点一次恢复', () => {
    const doc = setup()
    const slot = doc.slots[0]
    addImageDisplay(doc, { image: 'head.png', slot: slot.name, width: 80, height: 80 })
    expect(slot.attachment).toBe('head')

    // 点当前显示的 → 隐藏（插槽进入「都不显示」状态）
    expect(toggleSlotDisplay(doc, slot.name, 'head')).toBe(true)
    expect(slot.attachment).toBe('')
    // 再点一次同一个 → 又显示回来
    toggleSlotDisplay(doc, slot.name, 'head')
    expect(slot.attachment).toBe('head')
    // 点另一个 display → 是切换而不是隐藏
    toggleSlotDisplay(doc, slot.name, 'body')
    expect(slot.attachment).toBe('body')
  })

  it('切换不存在的插槽返回失败，不产生脏数据', () => {
    const doc = setup()
    expect(toggleSlotDisplay(doc, 'nope', 'body')).toBe(false)
  })

  it('隐藏后运行期 setup 显示项解析为「不显示」（displayIndex -1）', () => {
    const doc = setup()
    const slot = doc.slots[0]
    // 把当前显示的 display 再点一次 → 隐藏
    toggleSlotDisplay(doc, slot.name, slot.attachment)
    expect(slot.attachment).toBe('')

    const { asset } = compileDocument(doc)
    const index = asset.slots.findIndex((item) => item.name === slot.name)
    expect(asset.slots[index].setupAttachment).toBe('')
    const skeleton = new Skeleton(asset)
    skeleton.applyRuntimeMaps(buildRuntimeMaps(asset))
    // -1 是「不显示任何附件」的合法值（不是「退化成第一个附件」）
    expect(skeleton.setupDisplayIndex[index]).toBe(-1)
  })

  it('转网格后带权重与三角面，UV 保持在原 Region 矩形内', () => {
    const doc = setup()
    const slot = doc.slots[0]
    const result = convertRegionToMesh(doc, slot.name, slot.attachment, 3)
    expect(result).not.toBeNull()
    expect(result?.vertices).toBe(16)
    expect(result?.triangles).toBe(18)

    const attachment = findAttachment(doc, slot.name, slot.attachment)
    expect(attachment?.type).toBe('mesh')
    expect(attachment?.vertices.every((v) => v.weights.length === 1 && v.weights[0].bone === 'root')).toBe(true)
    for (const uv of attachment?.uvs ?? []) {
      expect(uv).toBeGreaterThanOrEqual(0)
      expect(uv).toBeLessThanOrEqual(1)
    }
  })

  it('删除附件会同时清掉 setup 附件名与 FFD 轨道', () => {
    const doc = setup()
    const slot = doc.slots[0]
    doc.animations.push({
      name: 'a',
      duration: 1,
      bones: [],
      slots: [],
      deforms: [{ slot: slot.name, attachment: slot.attachment, frames: [] }],
      drawOrder: [],
      events: [],
      constraints: []
    })
    deleteAttachment(doc, slot.name, slot.attachment)
    expect(findAttachment(doc, slot.name, slot.attachment)).toBeNull()
    expect(doc.slots[0].attachment).toBe('')
    expect(doc.animations[0].deforms).toHaveLength(0)
  })
})

describe('拖动内部顶点时的 UV 重算', () => {
  it('isInteriorVertex：中心点算内部，角点与边点不算', () => {
    const grid = createGridMesh({ x: 1, y: 1 }, 3)
    // 4×4 顶点，编号 = row * 4 + col，行 0 在底部
    expect(isInteriorVertex(grid.triangles, 5)).toBe(true)
    expect(isInteriorVertex(grid.triangles, 10)).toBe(true)
    expect(isInteriorVertex(grid.triangles, 0)).toBe(false) // 角点
    expect(isInteriorVertex(grid.triangles, 1)).toBe(false) // 底边
    expect(isInteriorVertex(grid.triangles, 4)).toBe(false) // 左边
  })

  it('fitUvField：用邻居样本拟合出原映射，任意位置都能还原应有的 UV', () => {
    const grid = createGridMesh({ x: 2, y: 1 }, 3)
    const centre = 5
    const neighbours = new Set<number>()
    for (let t = 0; t + 2 < grid.triangles.length; t += 3) {
      const triangle = [grid.triangles[t], grid.triangles[t + 1], grid.triangles[t + 2]]
      if (!triangle.includes(centre)) continue
      for (const index of triangle) if (index !== centre) neighbours.add(index)
    }
    const field = fitUvField(
      [...neighbours].map((index) => ({
        x: grid.vertices[index].x,
        y: grid.vertices[index].y,
        u: grid.uvs[index * 2],
        v: grid.uvs[index * 2 + 1]
      }))
    )!

    // 邻居自己的位置喂回去 → 得到它们自己的 UV（栅格映射是线性的，应精确吻合）
    for (const index of neighbours) {
      const uv = field(grid.vertices[index].x, grid.vertices[index].y)
      expect(uv.u).toBeCloseTo(grid.uvs[index * 2], 6)
      expect(uv.v).toBeCloseTo(grid.uvs[index * 2 + 1], 6)
    }
    // 中心点原位置亦然
    const centreUv = field(grid.vertices[centre].x, grid.vertices[centre].y)
    expect(centreUv.u).toBeCloseTo(grid.uvs[centre * 2], 6)
    expect(centreUv.v).toBeCloseTo(grid.uvs[centre * 2 + 1], 6)
    // 顶点被挪到右边后：UV 换成「原映射在该处应有的值」——u 变大，贴图不被拽出尖角
    const moved = field(grid.vertices[centre].x + 0.2, grid.vertices[centre].y)
    expect(moved.u).toBeGreaterThan(grid.uvs[centre * 2])
  })

  it('fitUvField：样本不足或共线（退化）时返回 null，调用方保持原 UV', () => {
    expect(fitUvField([])).toBeNull()
    expect(
      fitUvField([
        { x: 0, y: 0, u: 0, v: 0 },
        { x: 1, y: 0, u: 1, v: 0 }
      ])
    ).toBeNull()
    expect(
      fitUvField([
        { x: 0, y: 0, u: 0, v: 0 },
        { x: 1, y: 0, u: 1, v: 0 },
        { x: 2, y: 0, u: 2, v: 0 }
      ])
    ).toBeNull()
  })
})

describe('网格拓扑编辑与还原', () => {
  const setup = () => {
    const doc = createEmptyDocument('t')
    doc.bones.push({ ...requireBone('root'), name: 'root' })
    createRegionFromImage(doc, { image: 'body.png', bone: 'root', width: 200, height: 100 })
    const slot = doc.slots[0]
    convertRegionToMesh(doc, slot.name, slot.attachment, 2)
    return { doc, slot: slot.name, attachment: slot.attachment }
  }

  it('Region → Mesh → Region：尺寸与 UV 精确还原，顶点 / 三角面清空', () => {
    const { doc, slot, attachment } = setup()
    const mesh = findAttachment(doc, slot, attachment)
    expect(mesh?.type).toBe('mesh')
    // 转换时留下源 Region 快照
    expect(mesh?.regionSnapshot?.uvs).toEqual([0, 0, 1, 0, 1, 1, 0, 1])

    expect(deleteMeshVertex(doc, slot, attachment, 0)).toBe(true)
    expect(convertMeshToRegion(doc, slot, attachment)).toBe(true)

    const region = findAttachment(doc, slot, attachment)
    expect(region?.type).toBe('region')
    expect(region?.vertices).toHaveLength(0)
    expect(region?.triangles).toHaveLength(0)
    expect(region?.size.x).toBeCloseTo(2, 5)
    expect(region?.size.y).toBeCloseTo(1, 5)
    expect(region?.uvs).toEqual([0, 0, 1, 0, 1, 1, 0, 1])
    expect(region?.regionSnapshot).toBeUndefined()

    // 已经不是网格了，再还原一次应当失败
    expect(convertMeshToRegion(doc, slot, attachment)).toBe(false)
  })

  it('插入顶点：三角形一分为三，UV 与权重按位置插值', () => {
    const { doc, slot, attachment } = setup()
    const mesh = findAttachment(doc, slot, attachment)!
    const beforeVertices = mesh.vertices.length
    const beforeTriangles = mesh.triangles.length / 3

    const index = insertMeshVertex(doc, slot, attachment, { x: 0, y: 0 })
    expect(index).toBe(beforeVertices)
    expect(mesh.vertices).toHaveLength(beforeVertices + 1)
    expect(mesh.triangles.length / 3).toBe(beforeTriangles + 2)
    // 网格正中心：UV 应落在图片中间
    expect(mesh.uvs[index! * 2]).toBeCloseTo(0.5, 2)
    expect(mesh.uvs[index! * 2 + 1]).toBeCloseTo(0.5, 2)
    expect(mesh.vertices[index!].weights.map((weight) => weight.bone)).toEqual(['root'])

    // 网格之外插不进去
    expect(insertMeshVertex(doc, slot, attachment, { x: 99, y: 99 })).toBeNull()
  })

  it('插入顶点后做局部重连：贴近边插入不再留下细长三角形', () => {
    const { doc, slot, attachment } = setup()
    const mesh = findAttachment(doc, slot, attachment)!
    const beforeTriangles = mesh.triangles.length / 3

    // 网格 2×2、尺寸 2×1（x ∈ [-1,1]、y ∈ [-0.5,0.5]）：
    // (-0.5,-0.45) 贴近底边、但离边 0.05 > 吸附容差（约 0.033）→ 走「三角形内部」分支
    const index = insertMeshVertex(doc, slot, attachment, { x: -0.5, y: -0.45 })
    expect(index).not.toBeNull()
    // 拆三份 + 翻转：数量仍是 +2（翻转只换对角线，不增删三角形）
    expect(mesh.triangles.length / 3).toBe(beforeTriangles + 2)

    // 只拆三份时新点只连 3 个邻居；局部翻转后连到 4 个（与 DragonBones 添加顶点一致）
    const neighbours = new Set<number>()
    for (let t = 0; t + 2 < mesh.triangles.length; t += 3) {
      const tri = [mesh.triangles[t], mesh.triangles[t + 1], mesh.triangles[t + 2]]
      if (tri.includes(index!)) for (const v of tri) if (v !== index) neighbours.add(v)
    }
    expect(neighbours.size).toBeGreaterThanOrEqual(4)

    // 拓扑合法：无退化三角形，绕向与插入前一致
    const orient = (t: number): number => {
      const a = mesh.vertices[mesh.triangles[t]]
      const b = mesh.vertices[mesh.triangles[t + 1]]
      const c = mesh.vertices[mesh.triangles[t + 2]]
      return (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)
    }
    const sign = Math.sign(orient(0))
    for (let t = 0; t + 2 < mesh.triangles.length; t += 3) {
      expect(Math.abs(orient(t))).toBeGreaterThan(1e-9)
      expect(Math.sign(orient(t))).toBe(sign)
    }
  })

  it('局部翻转的几何判据：外接圆判定与绕向无关，翻转只换对角线', () => {
    // (0,0)(1,0)(0,1) 的外接圆：圆心 (0.5,0.5)、半径 √0.5 ≈ 0.707
    expect(inCircle({ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 0.25, y: 0.25 })).toBe(true)
    expect(inCircle({ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 3, y: 3 })).toBe(false)
    // 三个点顺时针给出时，判据不变（行列式符号随绕向翻转，已抵消）
    expect(inCircle({ x: 0, y: 1 }, { x: 1, y: 0 }, { x: 0, y: 0 }, { x: 0.25, y: 0.25 })).toBe(true)

    // 方形 + 贴底边的新点（按「拆三份」的星形三角化给出）
    const vertices = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
      { x: 0.5, y: 0.05 }
    ]
    const split = [0, 1, 4, 1, 2, 4, 2, 0, 4, 0, 2, 3]
    const neighbours = (triangles: readonly number[]): number => {
      const set = new Set<number>()
      for (let t = 0; t + 2 < triangles.length; t += 3) {
        const tri = [triangles[t], triangles[t + 1], triangles[t + 2]]
        if (tri.includes(4)) for (const v of tri) if (v !== 4) set.add(v)
      }
      return set.size
    }
    expect(neighbours(split)).toBe(3)

    const refined = refineAroundVertex(vertices, split, 4)

    expect(neighbours(refined)).toBe(4)
    expect(refined).toHaveLength(split.length)
  })

  it('点在已有网格线上：把那条边一分为二（相邻两个三角形各拆成两个）', () => {
    const { doc, slot, attachment } = setup()
    const mesh = findAttachment(doc, slot, attachment)!
    const beforeVertices = mesh.vertices.length
    const beforeTriangles = mesh.triangles.length / 3
    const areaOf = (t: number): number => {
      const p = mesh.vertices[mesh.triangles[t]]
      const q = mesh.vertices[mesh.triangles[t + 1]]
      const r = mesh.vertices[mesh.triangles[t + 2]]
      return ((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)) / 2
    }
    const sign = Math.sign(areaOf(0))

    // 内部边 (-1,0)-(0,0) 的中点：这条边被上下两个三角形共享
    const index = insertMeshVertex(doc, slot, attachment, { x: -0.5, y: 0 })

    expect(index).toBe(beforeVertices)
    expect(mesh.vertices).toHaveLength(beforeVertices + 1)
    // 两个三角形各一分为二 → 三角面 +2
    expect(mesh.triangles.length / 3).toBe(beforeTriangles + 2)
    // 新顶点精确落在边线上
    expect(mesh.vertices[index!].x).toBeCloseTo(-0.5, 5)
    expect(mesh.vertices[index!].y).toBeCloseTo(0, 5)
    // UV 按边上的比例插值（中点 = 两端平均）
    const vertexAt = (x: number, y: number): number =>
      mesh.vertices.findIndex((v) => Math.abs(v.x - x) < 1e-6 && Math.abs(v.y - y) < 1e-6)
    const iLeft = vertexAt(-1, 0)
    const iRight = vertexAt(0, 0)
    expect(mesh.uvs[index! * 2]).toBeCloseTo((mesh.uvs[iLeft * 2] + mesh.uvs[iRight * 2]) / 2, 5)
    expect(mesh.uvs[index! * 2 + 1]).toBeCloseTo((mesh.uvs[iLeft * 2 + 1] + mesh.uvs[iRight * 2 + 1]) / 2, 5)
    // 绕向不变：拆边不能把三角形拆翻面
    for (let t = 0; t + 2 < mesh.triangles.length; t += 3) {
      expect(Math.sign(areaOf(t))).toBe(sign)
    }
  })

  it('点在凸包边上：只拆相邻的那一个三角形', () => {
    const { doc, slot, attachment } = setup()
    const mesh = findAttachment(doc, slot, attachment)!
    const beforeTriangles = mesh.triangles.length / 3

    // 外边界边 (-1,-0.5)-(0,-0.5) 的中点：只属于一个三角形
    const index = insertMeshVertex(doc, slot, attachment, { x: -0.5, y: -0.5 })

    expect(index).not.toBeNull()
    expect(mesh.triangles.length / 3).toBe(beforeTriangles + 1)
    expect(mesh.vertices[index!].y).toBeCloseTo(-0.5, 5)
  })

  it('端点附近（点在已有顶点上）仍走三角形内部插点，不会被当成「线上」', () => {
    const { doc, slot, attachment } = setup()
    const mesh = findAttachment(doc, slot, attachment)!
    const beforeTriangles = mesh.triangles.length / 3

    // (0,0) 正是 3x3 网格的中心顶点：距离最近边为 0 但处于端点 → 保持原行为（拆成 3 个）
    insertMeshVertex(doc, slot, attachment, { x: 0, y: 0 })
    expect(mesh.triangles.length / 3).toBe(beforeTriangles + 2)
  })

  it('删除顶点：顶点与相关三角面移除，用邻居重新三角化补洞且不留悬空下标', () => {
    const { doc, slot, attachment } = setup()
    const mesh = findAttachment(doc, slot, attachment)!
    const beforeVertices = mesh.vertices.length

    expect(deleteMeshVertex(doc, slot, attachment, 0)).toBe(true)
    expect(mesh.vertices).toHaveLength(beforeVertices - 1)
    expect(mesh.triangles.length % 3).toBe(0)
    expect(mesh.triangles.length).toBeGreaterThan(0)
    expect(Math.max(...mesh.triangles)).toBeLessThan(mesh.vertices.length)
    expect(mesh.uvs).toHaveLength(mesh.vertices.length * 2)
  })
})

describe('权重', () => {
  const samples = [
    { slot: 's', attachment: 'a', vertex: 0, x: 0, y: 0 },
    { slot: 's', attachment: 'a', vertex: 1, x: 10, y: 0 }
  ]

  const setup = () => {
    const doc = createEmptyDocument('w')
    doc.bones.push(requireBone('root'), requireBone('arm'))
    createRegionFromImage(doc, { image: 'x.png', bone: 'root', width: 100, height: 100, slotName: 's', attachmentName: 'a' })
    convertRegionToMesh(doc, 's', 'a', 1)
    return doc
  }

  it('刷权重后总权重仍为 1', () => {
    const doc = setup()
    // 两个样本都在半径内（画笔按样本传入的世界坐标判定距离）
    const touched = paintWeights(doc, samples, 'arm', { x: 0, y: 0 }, 20, 1, 'replace')
    expect(touched).toBe(2)
    const vertex = findAttachment(doc, 's', 'a')?.vertices[0]
    const total = vertex?.weights.reduce((sum, w) => sum + w.weight, 0) ?? 0
    expect(total).toBeCloseTo(1, 5)
    expect(vertex?.weights.find((w) => w.bone === 'arm')?.weight).toBeCloseTo(1, 5)
  })

  it('半径外顶点不受影响', () => {
    const doc = setup()
    const touched = paintWeights(doc, samples, 'arm', { x: 0, y: 0 }, 0.5, 1, 'add')
    expect(touched).toBe(1)
  })

  it('衰减：中心权重高于边缘（Feather 控制外圈占比）', () => {
    const doc = setup()
    // Feather 90%：只有最里面 10% 是满强度，外圈线性衰减
    paintWeights(doc, samples, 'arm', { x: 5, y: 0 }, 12, 0.8, 'replace', true, 0.9)
    const vertex = findAttachment(doc, 's', 'a')?.vertices[1]
    const weight = vertex?.weights.find((w) => w.bone === 'arm')?.weight ?? 0
    expect(weight).toBeGreaterThan(0.8 * 0.6)
    expect(weight).toBeLessThan(0.8)
  })

  it('Feather = 0 是硬边：半径内权重一致', () => {
    const doc = setup()
    paintWeights(doc, samples, 'arm', { x: 5, y: 0 }, 12, 0.5, 'replace', false, 0)
    for (const index of [0, 1]) {
      const weight =
        findAttachment(doc, 's', 'a')?.vertices[index].weights.find((w) => w.bone === 'arm')?.weight ?? 0
      expect(weight).toBeCloseTo(0.5, 5)
    }
  })

  it('Strength 是上限：同一处反复刷不会越刷越浓', () => {
    const doc = setup()
    const vertex = findAttachment(doc, 's', 'a')!.vertices[0]
    for (let i = 0; i < 6; i++) {
      paintWeights(doc, [samples[0]], 'arm', { x: 0, y: 0 }, 20, 0.3, 'add', false)
    }
    expect(vertex.weights.find((w) => w.bone === 'arm')?.weight ?? 0).toBeCloseTo(0.3, 5)
  })

  it('视口的刷子渐变与落笔用同一条衰减曲线（Feather）', () => {
    // Feather 0 = 硬边：整圈都是满强度
    expect(brushFalloffStops(0).every(([, strength]) => strength === 1)).toBe(true)
    // Feather 100%：从中心 1 线性衰减到边缘 0
    const soft = brushFalloffStops(1)
    expect(soft[0][1]).toBeCloseTo(1, 5)
    expect(soft[soft.length - 1][1]).toBeCloseTo(0, 5)
    expect(soft[4][1]).toBeCloseTo(1 - 4 / 8, 5)
  })

  it('subtract 可以把权重刷回 0 并归一化给其它骨骼', () => {
    const doc = setup()
    const vertex = findAttachment(doc, 's', 'a')?.vertices[0]
    applyVertexWeight(vertex!.weights, 'arm', 0.5)
    applyVertexWeight(vertex!.weights, 'arm', 0)
    expect(vertex?.weights.some((w) => w.bone === 'arm')).toBe(false)
    expect(vertex?.weights[0].weight).toBeCloseTo(1, 5)
  })

  it('单骨骼顶点：超过 1 停在 100%，减到 0 就保持 0（不会跳回 100%）', () => {
    const doc = setup()
    const vertex = findAttachment(doc, 's', 'a')!.vertices[0]
    // convertRegionToMesh 生成的顶点只绑宿主骨骼
    expect(vertex.weights).toEqual([{ bone: 'root', weight: 1 }])
    // 超过 1：夹在 100%，不会回绕成 0
    applyVertexWeight(vertex.weights, 'root', 1.5)
    expect(vertex.weights).toEqual([{ bone: 'root', weight: 1 }])
    // 减到 0：保持「空权重表」= 不受任何骨骼影响 —— 以前这里会被塞回 1（减到 0 又变 100%）
    applyVertexWeight(vertex.weights, 'root', 0)
    expect(vertex.weights).toEqual([])
  })

  it('grow（Unity 的 Grow and Shrink）：不会给还没受该骨骼影响的顶点新增权重', () => {
    const doc = setup()
    const vertex = findAttachment(doc, 's', 'a')!.vertices[0]
    expect(vertex.weights.some((w) => w.bone === 'arm')).toBe(false)

    // 普通 add 会把这根骨骼"引进"这个顶点（Unity 的 Add and Subtract）
    expect(paintWeights(doc, [samples[0]], 'arm', { x: 0, y: 0 }, 20, 0.5, 'add')).toBe(1)
    expect(vertex.weights.find((w) => w.bone === 'arm')?.weight ?? 0).toBeGreaterThan(0)

    // grow 跳过它：一根都没刷到
    const grown = setup()
    const other = findAttachment(grown, 's', 'a')!.vertices[0]
    expect(paintWeights(grown, [samples[0]], 'arm', { x: 0, y: 0 }, 20, 0.5, 'grow')).toBe(0)
    expect(other.weights.some((w) => w.bone === 'arm')).toBe(false)

    // 已受影响但低于上限的顶点：grow 把它推到 Strength（超过上限则保持不动）
    const seeded = setup()
    const seededVertex = findAttachment(seeded, 's', 'a')!.vertices[0]
    paintWeights(seeded, [samples[0]], 'root', { x: 0, y: 0 }, 20, 0.2, 'replace', false)
    expect(paintWeights(seeded, [samples[0]], 'root', { x: 0, y: 0 }, 20, 0.5, 'grow', false)).toBe(1)
    expect(seededVertex.weights.find((w) => w.bone === 'root')?.weight ?? 0).toBeCloseTo(0.5, 5)
  })

  it('smooth（Unity 的 Smooth）：把顶点权重朝邻居平均，并保持总和为 1', () => {
    const doc = setup()
    const mesh = findAttachment(doc, 's', 'a')!
    // 让 1 号顶点整根换成 arm，制造「自己和邻居不一样」的局面
    paintWeights(doc, [samples[1]], 'arm', { x: 10, y: 0 }, 20, 1, 'replace')
    expect(mesh.vertices[1].weights).toEqual([{ bone: 'arm', weight: 1 }])

    // 0 号顶点只有 root：平滑后应带上邻居的 arm，并接近均分
    expect(paintWeights(doc, [samples[0]], 'root', { x: 0, y: 0 }, 20, 1, 'smooth')).toBeGreaterThanOrEqual(1)
    const smoothed = mesh.vertices[0].weights
    expect(smoothed.reduce((sum, w) => sum + w.weight, 0)).toBeCloseTo(1, 5)
    expect(smoothed.find((w) => w.bone === 'arm')?.weight ?? 0).toBeGreaterThan(0.2)
    expect(smoothed.find((w) => w.bone === 'root')?.weight ?? 0).toBeGreaterThan(0.2)
  })

  it('Normalize 关掉（Unity 的 Normalize 取消勾选）时只改目标骨骼，不再重分配其它骨骼', () => {
    const doc = setup()
    const vertex = findAttachment(doc, 's', 'a')!.vertices[0]
    // 开着 Normalize：arm 0.5，root 被压到 0.5，总和仍是 1
    paintWeights(doc, [samples[0]], 'arm', { x: 0, y: 0 }, 20, 0.5, 'add')
    expect(vertex.weights.find((w) => w.bone === 'arm')?.weight ?? 0).toBeCloseTo(0.5, 5)
    expect(vertex.weights.find((w) => w.bone === 'root')?.weight ?? 0).toBeCloseTo(0.5, 5)

    // 关掉：arm 直接到上限 1，root 原样留在 0.5（和 Unity 一样，权重和可以 ≠ 1）
    paintWeights(doc, [samples[0]], 'arm', { x: 0, y: 0 }, 20, 1, 'add', false)
    expect(vertex.weights.find((w) => w.bone === 'arm')?.weight ?? 0).toBeCloseTo(1, 5)
    expect(vertex.weights.find((w) => w.bone === 'root')?.weight ?? 0).toBeCloseTo(0.5, 5)
  })

  it('自动权重：结果与现状一致时不计入 touched（调用方据此提示「没有变化」）', () => {
    const doc = setup()
    const mesh = findAttachment(doc, 's', 'a')!
    mesh.vertices[0].weights = [] // 模拟还没绑过权重
    const one = [{ name: 'root', ax: 0, ay: 0, bx: 1, by: 0 }]
    // 从无到有 → 算作处理过
    expect(autoWeights(doc, [samples[0]], one, { falloff: 2 })).toBe(1)
    // 同样输入再算一次：结果完全一致 → 0（不是「失败」，而是本来就该是这个结果）
    expect(autoWeights(doc, [samples[0]], one, { falloff: 2 })).toBe(0)
  })

  it('自动权重：最近的骨骼权重最大且总和为 1', () => {
    const doc = setup()
    const touched = autoWeights(
      doc,
      [{ slot: 's', attachment: 'a', vertex: 0, x: 0, y: 0 }],
      [
        { name: 'root', ax: 0, ay: 0, bx: 1, by: 0 },
        { name: 'arm', ax: 50, ay: 50, bx: 51, by: 50 }
      ],
      { falloff: 2 }
    )
    expect(touched).toBe(1)
    const weights = findAttachment(doc, 's', 'a')?.vertices[0].weights ?? []
    expect(weights[0].bone).toBe('root')
    expect(weights.reduce((sum, w) => sum + w.weight, 0)).toBeCloseTo(1, 5)
  })
})

describe('顶点权重：面板里改单根骨骼的权重（setVertexWeight）', () => {
  const setup = () => {
    const doc = createEmptyDocument('vw')
    doc.bones.push(requireBone('root'), requireBone('arm'))
    createRegionFromImage(doc, { image: 'x.png', bone: 'root', width: 100, height: 100, slotName: 's', attachmentName: 'a' })
    convertRegionToMesh(doc, 's', 'a', 1)
    const mesh = findAttachment(doc, 's', 'a')!
    mesh.bones = ['root', 'arm']
    // 顶点起初独占 root，模拟「刚绑上第二根骨骼、还没刷权重」的状态
    for (const vertex of mesh.vertices) vertex.weights = [{ bone: 'root', weight: 1 }]
    return doc
  }
  const weightsOf = (doc: ReturnType<typeof setup>) =>
    Object.fromEntries(
      findAttachment(doc, 's', 'a')!.vertices[0].weights.map((entry) => [
        entry.bone,
        Math.round(entry.weight * 1000) / 1000
      ])
    )

  it('设成 0.3 → 另一根拿 0.7，权和仍是 1', () => {
    const doc = setup()
    expect(setVertexWeight(doc, 's', 'a', 0, 'arm', 0.3)).toBe(true)
    expect(weightsOf(doc)).toEqual({ arm: 0.3, root: 0.7 })
  })

  it('设成 1 → 独占，其它骨骼被清掉（不留 0 权重残渣）', () => {
    const doc = setup()
    expect(setVertexWeight(doc, 's', 'a', 0, 'arm', 1)).toBe(true)
    expect(weightsOf(doc)).toEqual({ arm: 1 })
  })

  it('设成 0 → 这根骨骼被移除，剩下那根回到 1', () => {
    const doc = setup()
    setVertexWeight(doc, 's', 'a', 0, 'arm', 0.4)
    expect(setVertexWeight(doc, 's', 'a', 0, 'arm', 0)).toBe(true)
    expect(weightsOf(doc)).toEqual({ root: 1 })
  })

  it('已有其它骨骼时按原比例分摊剩余量', () => {
    const doc = setup()
    const mesh = findAttachment(doc, 's', 'a')!
    doc.bones.push(requireBone('hand'))
    mesh.bones = ['root', 'arm', 'hand']
    mesh.vertices[0].weights = [
      { bone: 'arm', weight: 0.25 },
      { bone: 'hand', weight: 0.75 }
    ]
    setVertexWeight(doc, 's', 'a', 0, 'arm', 0.5)
    expect(weightsOf(doc)).toEqual({ arm: 0.5, hand: 0.5 })
  })

  it('未绑定骨骼 / 越界顶点 / 无变化都不动作', () => {
    const doc = setup()
    expect(setVertexWeight(doc, 's', 'a', 0, 'nope', 0.5)).toBe(false)
    expect(setVertexWeight(doc, 's', 'a', 99, 'arm', 0.5)).toBe(false)
    expect(setVertexWeight(doc, 's', 'a', 0, 'root', 1)).toBe(false)
  })

  it('只绑一根骨骼的网格：权重只能是 1（权和 < 1 会让顶点朝原点塌陷）', () => {
    const doc = setup()
    findAttachment(doc, 's', 'a')!.bones = ['root']
    expect(setVertexWeight(doc, 's', 'a', 0, 'root', 0.3)).toBe(false)
    expect(weightsOf(doc)).toEqual({ root: 1 })
  })
})

describe('权重修剪（Spine 的 Prune）', () => {
  const setup = () => {
    const doc = createEmptyDocument('w')
    doc.bones.push(
      requireBone('root'),
      requireBone('arm'),
      requireBone('hand'),
      requireBone('leg'),
      requireBone('tail')
    )
    createRegionFromImage(doc, { image: 'x.png', bone: 'root', width: 100, height: 100, slotName: 's', attachmentName: 'a' })
    convertRegionToMesh(doc, 's', 'a', 1)
    const mesh = findAttachment(doc, 's', 'a')!
    mesh.bones = ['root', 'arm', 'hand', 'leg', 'tail']
    return { doc, mesh }
  }

  const total = (weights: ReadonlyArray<{ bone: string; weight: number }>): number =>
    weights.reduce((sum, entry) => sum + entry.weight, 0)

  it('超过 4 根骨骼：按权重降序只留前 4 根并重新归一化', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'root', weight: 0.3 },
      { bone: 'arm', weight: 0.25 },
      { bone: 'hand', weight: 0.2 },
      { bone: 'leg', weight: 0.15 },
      { bone: 'tail', weight: 0.1 }
    ]

    const result = trimVertexWeights(doc, 's', 'a', { maxInfluences: 4, threshold: 0 })

    expect(result).toEqual({ touched: 1, removed: 1, capped: 1 })
    expect(mesh.vertices[0].weights.map((w) => w.bone)).toEqual(['root', 'arm', 'hand', 'leg'])
    expect(total(mesh.vertices[0].weights)).toBeCloseTo(1, 5)
  })

  it('阈值以下的影响被丢掉；阈值比所有权重都大时至少留最大的一项', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'root', weight: 0.5 },
      { bone: 'arm', weight: 0.3 },
      { bone: 'hand', weight: 0.008 },
      { bone: 'leg', weight: 0.004 }
    ]

    const result = trimVertexWeights(doc, 's', 'a', { threshold: 0.01 })

    expect(result.touched).toBe(1)
    expect(result.removed).toBe(2)
    expect(mesh.vertices[0].weights.map((w) => w.bone)).toEqual(['root', 'arm'])
    expect(total(mesh.vertices[0].weights)).toBeCloseTo(1, 5)

    // 全部小于阈值：不该裁成空表（那会让顶点失去蒙皮），留最大的一项
    mesh.vertices[1].weights = [
      { bone: 'arm', weight: 0.004 },
      { bone: 'hand', weight: 0.002 }
    ]
    trimVertexWeights(doc, 's', 'a', { threshold: 0.05, vertices: [1] })
    expect(mesh.vertices[1].weights).toEqual([{ bone: 'arm', weight: 1 }])
  })

  it('本来就已经够干净时不动（touched 0，也不重排数组）', () => {
    const { doc, mesh } = setup()
    const clean = [
      { bone: 'arm', weight: 0.5 },
      { bone: 'root', weight: 0.5 }
    ]
    mesh.vertices[0].weights = clean.map((entry) => ({ ...entry }))

    const result = trimVertexWeights(doc, 's', 'a')

    expect(result).toEqual({ touched: 0, removed: 0, capped: 0 })
    expect(mesh.vertices[0].weights).toEqual(clean)
  })

  it('同名骨骼先合并：重复条目不会白占一个名额', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'arm', weight: 0.5 },
      { bone: 'arm', weight: 0.3 },
      { bone: 'root', weight: 0.2 }
    ]

    const result = trimVertexWeights(doc, 's', 'a', { threshold: 0 })

    expect(result.touched).toBe(1)
    expect(mesh.vertices[0].weights).toHaveLength(2)
    expect(mesh.vertices[0].weights[0].bone).toBe('arm')
    expect(mesh.vertices[0].weights[0].weight).toBeCloseTo(0.8, 5)
    expect(mesh.vertices[0].weights[1].bone).toBe('root')
    expect(mesh.vertices[0].weights[1].weight).toBeCloseTo(0.2, 5)
  })

  it('只裁指定的顶点（框选之后只处理选中的那些）', () => {
    const { doc, mesh } = setup()
    for (const vertex of mesh.vertices) {
      vertex.weights = [
        { bone: 'root', weight: 0.4 },
        { bone: 'arm', weight: 0.3 },
        { bone: 'hand', weight: 0.2 },
        { bone: 'leg', weight: 0.06 },
        { bone: 'tail', weight: 0.04 }
      ]
    }

    const result = trimVertexWeights(doc, 's', 'a', { vertices: [2] })

    expect(result.touched).toBe(1)
    expect(mesh.vertices[2].weights).toHaveLength(4)
    expect(mesh.vertices[0].weights).toHaveLength(5)
  })

  it('空权重表保持空，也不会把 0 权重的条目留下', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = []
    mesh.vertices[1].weights = [
      { bone: 'root', weight: 1 },
      { bone: 'arm', weight: 0 }
    ]

    expect(trimVertexWeights(doc, 's', 'a').touched).toBe(1)
    expect(mesh.vertices[0].weights).toEqual([])
    expect(mesh.vertices[1].weights).toEqual([{ bone: 'root', weight: 1 }])
  })

  it('不是网格附件时安全返回', () => {
    const doc = createEmptyDocument('w')
    doc.bones.push(requireBone('root'))
    createRegionFromImage(doc, { image: 'x.png', bone: 'root', width: 100, height: 100, slotName: 's', attachmentName: 'a' })

    expect(trimVertexWeights(doc, 's', 'a')).toEqual({ touched: 0, removed: 0, capped: 0 })
  })

  it('预览只统计数字，不改文档（点按钮才生效）', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'root', weight: 0.3 },
      { bone: 'arm', weight: 0.25 },
      { bone: 'hand', weight: 0.2 },
      { bone: 'leg', weight: 0.15 },
      { bone: 'tail', weight: 0.1 }
    ]

    const preview = previewTrimWeights(doc, 's', 'a', { maxInfluences: 4, threshold: 0 })

    expect(preview).toEqual({ touched: 1, removed: 1, capped: 1 })
    expect(mesh.vertices[0].weights).toHaveLength(5)
  })

  it('countOverInfluenced：按合并后的骨骼数判定（0 权重与重复项不算）', () => {
    const { mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'root', weight: 0.3 },
      { bone: 'arm', weight: 0.25 },
      { bone: 'hand', weight: 0.2 },
      { bone: 'leg', weight: 0.15 },
      { bone: 'tail', weight: 0.1 }
    ]
    // 4 根有效 + 1 条 0 权重：不算超标
    mesh.vertices[1].weights = [
      { bone: 'root', weight: 0.4 },
      { bone: 'arm', weight: 0.3 },
      { bone: 'hand', weight: 0.2 },
      { bone: 'leg', weight: 0.1 },
      { bone: 'tail', weight: 0 }
    ]
    // 3 根有效 + 2 条重复：合并后仍是 3 根
    mesh.vertices[2].weights = [
      { bone: 'root', weight: 0.4 },
      { bone: 'arm', weight: 0.3 },
      { bone: 'hand', weight: 0.2 },
      { bone: 'root', weight: 0.05 },
      { bone: 'arm', weight: 0.05 }
    ]

    expect(countOverInfluenced(mesh, 4)).toBe(1)
    expect(countOverInfluenced(mesh, 3)).toBe(2)
    // 给了顶点范围就只统计范围内的（面板上警告数与「一键修剪」的作用范围一致）
    expect(countOverInfluenced(mesh, 4, [1, 2])).toBe(0)
    expect(countOverInfluenced(mesh, 4, [0, 1])).toBe(1)
  })
})

describe('权重骨骼列表', () => {
  const setup = () => {
    const doc = createEmptyDocument('w')
    doc.bones.push(requireBone('root'), requireBone('arm'))
    createRegionFromImage(doc, { image: 'x.png', bone: 'root', width: 100, height: 100, slotName: 's', attachmentName: 'a' })
    convertRegionToMesh(doc, 's', 'a', 1)
    return doc
  }

  it('weightBonesOf：优先显式列表，没有时按顶点权重推断（兼容老数据）', () => {
    const doc = setup()
    const mesh = findAttachment(doc, 's', 'a')!
    // 转网格时顶点已经绑上宿主骨骼 root 的权重 → 按权重推断出的列表就是它
    expect(weightBonesOf(mesh)).toEqual(['root'])

    // 老工程没有 bones 字段也一样：顶点权重里出现过的骨骼都算绑定
    // （按顶点顺序收集，所以覆盖了顶点 0 的 arm 会排在 root 前面）
    mesh.vertices[0].weights = [{ bone: 'arm', weight: 1 }]
    expect(weightBonesOf(mesh)).toEqual(['arm', 'root'])

    // 显式列表优先，并且去重
    mesh.bones = ['root', 'arm', 'root']
    expect(weightBonesOf(mesh)).toEqual(['root', 'arm'])
  })

  it('addWeightBone：加入列表；重复或骨骼不存在时返回 false', () => {
    const doc = setup()
    expect(addWeightBone(doc, 's', 'a', 'arm')).toBe(true)
    expect(weightBonesOf(findAttachment(doc, 's', 'a')!)).toEqual(['root', 'arm'])
    expect(addWeightBone(doc, 's', 'a', 'arm')).toBe(false)
    expect(addWeightBone(doc, 's', 'a', 'ghost')).toBe(false)
  })

  it('removeWeightBone：移除骨骼并清掉顶点权重，剩下的按比例归一化', () => {
    const doc = setup()
    const mesh = findAttachment(doc, 's', 'a')!
    addWeightBone(doc, 's', 'a', 'root')
    addWeightBone(doc, 's', 'a', 'arm')
    for (const vertex of mesh.vertices) {
      vertex.weights = [
        { bone: 'root', weight: 0.25 },
        { bone: 'arm', weight: 0.75 }
      ]
    }

    expect(removeWeightBone(doc, 's', 'a', 'arm')).toBe(true)
    expect(weightBonesOf(mesh)).toEqual(['root'])
    expect(mesh.vertices[0].weights).toHaveLength(1)
    // 不能留下 0.25：权重和小于 1 会让顶点朝原点塌陷，要按比例放大回去
    expect(mesh.vertices[0].weights[0].weight).toBeCloseTo(1, 5)

    expect(removeWeightBone(doc, 's', 'a', 'arm')).toBe(false)
  })

  it('removeWeightBone：删掉顶点最后一根骨骼时退回列表下一根（不让顶点失去蒙皮）', () => {
    const doc = setup()
    const mesh = findAttachment(doc, 's', 'a')!
    addWeightBone(doc, 's', 'a', 'root')
    addWeightBone(doc, 's', 'a', 'arm')
    for (const vertex of mesh.vertices) vertex.weights = [{ bone: 'arm', weight: 1 }]

    expect(removeWeightBone(doc, 's', 'a', 'arm')).toBe(true)
    // 列表里还有 root → 顶点退回 root（权重 1），不会变成「无蒙皮」
    expect(mesh.vertices[0].weights).toEqual([{ bone: 'root', weight: 1 }])

    // 列表里什么都不剩时才留空权重
    expect(removeWeightBone(doc, 's', 'a', 'root')).toBe(true)
    expect(mesh.vertices[0].weights).toHaveLength(0)
  })

  it('绑定关系随工程序列化往返（读取白名单里有 bones）', () => {
    const doc = setup()
    addWeightBone(doc, 's', 'a', 'arm')
    const restored = parseDocument(serializeDocument(doc)).document
    expect(weightBonesOf(findAttachment(restored, 's', 'a')!)).toEqual(['root', 'arm'])
  })
})

describe('关键帧命令', () => {
  const baseAnim = (): AuthoringAnimData => ({
    name: 'a',
    duration: 1,
    bones: [],
    slots: [],
    deforms: [],
    drawOrder: [],
    events: [],
    constraints: []
  })

  it('写入骨骼通道并按时间排序，同时间点覆盖', () => {
    const anim = baseAnim()
    keyBoneChannel(anim, 'root', 'rotate', 0.5, 30)
    keyBoneChannel(anim, 'root', 'rotate', 0.1, 10)
    keyBoneChannel(anim, 'root', 'rotate', 0.5, 45)
    const track = anim.bones[0]
    expect(track.rotate.map((k) => k.time)).toEqual([0.1, 0.5])
    expect(track.rotate[1].value).toBe(45)
  })

  it('translate 通道用二维关键帧', () => {
    const anim = baseAnim()
    keyBoneChannel(anim, 'root', 'translate', 0, { x: 1, y: 2 })
    expect(anim.bones[0].translate[0].value).toEqual({ x: 1, y: 2 })
  })

  it('删除最后一个关键帧会移除整条轨道', () => {
    const anim = baseAnim()
    keyBoneChannel(anim, 'root', 'rotate', 0, 10)
    expect(anim.bones).toHaveLength(1)
    expect(removeBoneKeyframe(anim, 'root', 'rotate', 0)).toBe(true)
    expect(anim.bones).toHaveLength(0)
  })

  it('pruneEmptyTracks 清理空轨道', () => {
    const anim = baseAnim()
    ensureBoneAnim(anim, 'root')
    anim.deforms.push({ slot: 's', attachment: 'a', frames: [] })
    pruneEmptyTracks(anim)
    expect(anim.bones).toHaveLength(0)
    expect(anim.deforms).toHaveLength(0)
  })

  it('FFD 关键帧写入与删除', () => {
    const anim = baseAnim()
    keyDeform(anim, 's', 'a', 0.25, [0.1, 0.2, 0, 0])
    const frame = anim.deforms[0].frames[0]
    expect(frame.offsets).toEqual([0.1, 0.2, 0, 0])
    expect(frame.easing).toBe(Easing.Linear)
    expect(removeDeformKeyframe(anim, 's', 'a', 0.25)).toBe(true)
    expect(anim.deforms).toHaveLength(0)
  })
})

describe('重命名（引用级联）', () => {
  function sampleDoc(): ReturnType<typeof createEmptyDocument> {
    const doc = createEmptyDocument('t')
    doc.bones.push({ ...requireBone('root'), name: 'root' })
    doc.bones.push({ ...requireBone('arm'), name: 'arm', parent: 'root' })
    doc.slots.push(
      createAuthoringSlot({
        name: 'hand',
        bone: 'arm',
        zOrder: 0,
        attachment: 'hand'
      })
    )
    // createEmptyDocument 自带 default 皮肤，附件清单直接挂进去
    doc.skins[0].slots.push({
      slot: 'hand',
      attachments: [
        createAuthoringAttachment({ name: 'hand', type: 'region', image: 'a.png' })
      ]
    })
    return doc
  }

  it('骨骼改名：父子引用、插槽宿主、动画轨道同步更新', () => {
    const doc = sampleDoc()
    doc.animations.push({
      name: 'walk',
      duration: 1,
      bones: [{ bone: 'arm', translate: [], rotate: [], scale: [], shear: [] }],
      slots: [],
      deforms: [],
      drawOrder: [],
      events: [],
      constraints: []
    })

    expect(checkRename(doc, { kind: 'bone' }, 'arm', 'forearm')).toBeNull()
    expect(applyRename(doc, { kind: 'bone' }, 'arm', 'forearm')).toBe(true)

    expect(doc.bones.find((b) => b.name === 'forearm')).toBeTruthy()
    expect(doc.bones.find((b) => b.name === 'arm')).toBeUndefined()
    // 子骨骼的 parent 跟着换（arm 没有子骨骼，root 的 parent 本来就是空）
    expect(doc.slots[0].bone).toBe('forearm')
    expect(doc.animations[0].bones[0].bone).toBe('forearm')
  })

  it('插槽改名：皮肤清单、绘制顺序帧、deform 轨道同步更新', () => {
    const doc = sampleDoc()
    doc.animations.push({
      name: 'walk',
      duration: 1,
      bones: [],
      slots: [{ slot: 'hand', color: [], displayIndex: [], displayAttachment: [], subArmature: [] }],
      deforms: [{ slot: 'hand', attachment: 'hand', frames: [] }],
      drawOrder: [{ time: 0, order: ['hand'] }],
      events: [],
      constraints: []
    })

    expect(applyRename(doc, { kind: 'slot' }, 'hand', 'palm')).toBe(true)
    expect(doc.slots[0].name).toBe('palm')
    expect(doc.skins[0].slots[0].slot).toBe('palm')
    expect(doc.animations[0].slots[0].slot).toBe('palm')
    expect(doc.animations[0].deforms[0].slot).toBe('palm')
    expect(doc.animations[0].drawOrder[0].order).toEqual(['palm'])
  })

  it('附件改名：插槽当前显示、动画 displayAttachment 同步更新', () => {
    const doc = sampleDoc()
    doc.animations.push({
      name: 'walk',
      duration: 1,
      bones: [],
      slots: [{ slot: 'hand', color: [], displayIndex: [], displayAttachment: ['hand', 'other'], subArmature: [] }],
      deforms: [{ slot: 'hand', attachment: 'hand', frames: [] }],
      drawOrder: [],
      events: [],
      constraints: []
    })

    expect(applyRename(doc, { kind: 'attachment', slot: 'hand' }, 'hand', 'fist')).toBe(true)
    expect(doc.skins[0].slots[0].attachments[0].name).toBe('fist')
    expect(doc.slots[0].attachment).toBe('fist')
    expect(doc.animations[0].slots[0].displayAttachment).toEqual(['fist', 'other'])
    expect(doc.animations[0].deforms[0].attachment).toBe('fist')
  })

  it('附件改名：只存在于非默认皮肤也能找到，且按同一皮肤判重', () => {
    const doc = sampleDoc()
    // 旧附件只放在 goblin 皮肤里（默认皮肤没有这个插槽）
    doc.skins[0].slots = []
    doc.skins.push({
      name: 'goblin',
      slots: [
        {
          slot: 'hand',
          attachments: [
            createAuthoringAttachment({ name: 'hand', type: 'region', image: 'a.png' }),
            createAuthoringAttachment({ name: 'claw', type: 'region', image: 'b.png' })
          ]
        }
      ]
    })

    // 同一个皮肤里已有 claw：必须拦截
    expect(checkRename(doc, { kind: 'attachment', slot: 'hand' }, 'hand', 'claw')).toContain('已经有一个')
    expect(applyRename(doc, { kind: 'attachment', slot: 'hand' }, 'hand', 'claw')).toBe(false)
    expect(doc.skins[1].slots[0].attachments.map((a) => a.name)).toEqual(['hand', 'claw'])

    // 不冲突时能正常改掉非默认皮肤里的附件
    expect(applyRename(doc, { kind: 'attachment', slot: 'hand' }, 'hand', 'fist')).toBe(true)
    expect(doc.skins[1].slots[0].attachments.map((a) => a.name)).toEqual(['fist', 'claw'])
  })

  it('重名 / 空名被预检拦截，不产生改动', () => {
    const doc = sampleDoc()
    expect(checkRename(doc, { kind: 'bone' }, 'arm', 'root')).toBe('已经有一个叫「root」的骨骼了')
    expect(checkRename(doc, { kind: 'slot' }, 'hand', '  ')).toBe('名字不能为空')
    expect(applyRename(doc, { kind: 'bone' }, 'arm', 'root')).toBe(false)
    // 名字没变：文档保持原样
    expect(doc.bones.map((b) => b.name)).toEqual(['root', 'arm'])
  })
})

function triangleAreaSum(
  points: ReadonlyArray<{ x: number; y: number }>,
  triangles: readonly number[]
): number {
  let sum = 0
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    const a = points[triangles[i]]
    const b = points[triangles[i + 1]]
    const c = points[triangles[i + 2]]
    sum += Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) * 0.5
  }
  return sum
}

function requireBone(name: string): import('@core/model/authoring').AuthoringBone {
  return {
    name,
    parent: '',
    localPosition: { x: 0, y: 0 },
    rotation: 0,
    localScale: { x: 1, y: 1 },
    localShear: { x: 0, y: 0 },
    inheritRotation: true,
    inheritScale: true,
    length: 0.5,
    color: '#ffffff',
    locked: false
  }
}

describe('附件解析：皮肤优先、跨皮肤兜底（resolveAttachment）', () => {
  /** default 皮肤有 spear（mesh）；girl 皮肤只有 dagger —— 复现「切过皮肤」的现实结构 */
  function setup() {
    const doc = createEmptyDocument()
    doc.skins[0].slots.push({
      slot: 'hand',
      attachments: [{ name: 'spear', type: 'mesh' } as never]
    })
    doc.skins.push({
      name: 'girl',
      slots: [{ slot: 'hand', attachments: [{ name: 'dagger', type: 'region' } as never] }]
    })
    return doc
  }

  it('当前皮肤里有就用当前皮肤那份（同名附件在不同皮肤里可以不一样）', () => {
    const doc = setup()
    doc.skins[1].slots[0].attachments.push({ name: 'spear', type: 'region' } as never)
    expect(resolveAttachment(doc, 'hand', 'spear', 'girl')?.type).toBe('region')
    expect(resolveAttachment(doc, 'hand', 'spear', 'default')?.type).toBe('mesh')
  })

  it('当前皮肤里没有该附件时跨皮肤兜底（切过皮肤不该让选中项整段失效）', () => {
    const doc = setup()
    // 实测过的场景：皮肤切到 girl 后再选 default 里的 spear，原来返回 null、高亮整段消失
    expect(resolveAttachment(doc, 'hand', 'spear', 'girl')?.name).toBe('spear')
  })

  it('没指定皮肤同样能解析；到处都没有时返回 null', () => {
    const doc = setup()
    expect(resolveAttachment(doc, 'hand', 'spear')?.name).toBe('spear')
    expect(resolveAttachment(doc, 'hand', 'nope', 'girl')).toBeNull()
    expect(resolveAttachment(doc, 'nope', 'spear', 'default')).toBeNull()
  })
})

describe('权重刷模式（Unity Weight Brush 的 Mode）', () => {
  const plain = { alt: false, shift: false }

  it('没按修饰键时用面板里的 Mode', () => {
    expect(brushModeFor(plain, baseBrushMode('addSubtract'))).toBe('add')
    expect(brushModeFor(plain, baseBrushMode('growShrink'))).toBe('grow')
    expect(brushModeFor(plain, baseBrushMode('smooth'))).toBe('smooth')
  })

  it('修饰键优先于 Mode：Alt 减少 / Shift 覆盖 / Ctrl 平滑 / Ctrl+Shift 生长', () => {
    const base = baseBrushMode('growShrink')
    expect(brushModeFor({ alt: true, shift: false }, base)).toBe('subtract')
    expect(brushModeFor({ alt: false, shift: true }, base)).toBe('replace')
    expect(brushModeFor({ alt: false, shift: false, ctrl: true }, base)).toBe('smooth')
    expect(brushModeFor({ alt: false, shift: true, ctrl: true }, base)).toBe('grow')
    // Ctrl+Shift+Alt = 收缩（生长模式下按住 Alt）
    expect(brushModeFor({ alt: true, shift: true, ctrl: true }, base)).toBe('subtract')
  })
})

describe('骨骼多选', () => {
  const selection = () => useSelectionStore.getState()

  beforeEach(() => {
    useSelectionStore.getState().clear()
  })

  it('单选会取代整批；Shift / Cmd 点击增删，新加进来的成为主选中', () => {
    selection().selectBone('armL')
    expect(selection().bones).toEqual(['armL'])
    expect(selection().bone).toBe('armL')

    selection().toggleBone('armR')
    expect(selection().bones).toEqual(['armL', 'armR'])
    expect(selection().bone).toBe('armR')

    // 移除的若不是主选中，主选中不变
    selection().toggleBone('armL')
    expect(selection().bones).toEqual(['armR'])
    expect(selection().bone).toBe('armR')

    // 再点一次取消最后一根 → 回到「没有选中对象」
    selection().toggleBone('armR')
    expect(selection().bones).toEqual([])
    expect(selection().kind).toBe('none')

    selection().selectBone('armL')
    selection().toggleBone('armR')
    selection().selectBone('head')
    expect(selection().bones).toEqual(['head'])
  })

  it('切到插槽 / 附件 / 约束时骨骼集合清空（叠加层不会还画着上一批骨骼）', () => {
    selection().selectBone('armL')
    selection().toggleBone('armR')
    selection().selectSlot('head')
    expect(selection().bones).toEqual([])

    selection().selectBone('armL')
    selection().toggleBone('armR')
    selection().selectAttachment('head', 'mesh')
    expect(selection().bones).toEqual([])

    selection().selectBone('armL')
    selection().selectConstraint('look')
    expect(selection().bones).toEqual([])
  })

  it('selectBones 保留点选顺序（最后一根是主选中）并去掉重复项', () => {
    selection().selectBones(['armL', 'armR', 'armL', 'head'])
    expect(selection().bones).toEqual(['armL', 'armR', 'head'])
    expect(selection().bone).toBe('head')
    expect(selection().kind).toBe('bone')

    selection().selectBones([])
    expect(selection().kind).toBe('none')
    expect(selection().bone).toBe('')
  })

  it('selectedObjects 是规范化的选中对象数组：骨骼多选逐个展开，附件在这一层叫 display', () => {
    selection().selectBone('armL')
    expect(selection().selectedObjects).toEqual([{ kind: 'bone', name: 'armL' }])

    selection().toggleBone('armR')
    expect(selection().selectedObjects).toEqual([
      { kind: 'bone', name: 'armL' },
      { kind: 'bone', name: 'armR' }
    ])

    selection().selectSlot('head')
    expect(selection().selectedObjects).toEqual([{ kind: 'slot', name: 'head' }])

    // 附件带上所属插槽：「哪个插槽下的哪个 display」才是完整身份
    selection().selectAttachment('head', 'mesh')
    expect(selection().selectedObjects).toEqual([{ kind: 'display', slot: 'head', name: 'mesh' }])

    // 约束不在 bone / slot / display 三类里，数组为空（要看对象选中得读 kind）
    selection().selectConstraint('look')
    expect(selection().selectedObjects).toEqual([])
  })

  it('点了骨骼就清掉资源面板里选中的图片（两处选中不能同时亮着）', () => {
    selection().setPickedImages(['a.png', 'b.png'])
    expect(selection().pickedImages).toEqual(['a.png', 'b.png'])

    selection().selectBone('armL')
    expect(selection().pickedImages).toEqual([])

    // 选中 display 同样清掉
    selection().setPickedImages(['c.png'])
    selection().selectAttachment('head', 'mesh')
    expect(selection().pickedImages).toEqual([])

    // 但重复选中「已经是它」的对象时语义没变 → 不该把图片选中清掉
    selection().setPickedImages(['d.png'])
    selection().selectAttachment('head', 'mesh')
    expect(selection().pickedImages).toEqual(['d.png'])
  })

  it('selectBone 保留 slot/attachment（权重刷要用），所以「点回同一张图片」只能靠 kind 判是否真的换了对象', () => {
    selection().selectAttachment('head', 'mesh')
    selection().selectBone('armL')

    // 关键前提：kind 换了，但 slot / attachment 仍留着 ——
    // 消费方只比这两个字段就会把「点回同一张图片」误判成「没变化」而静默跳过（视口的点选判重踩过）
    expect(selection().kind).toBe('bone')
    expect(selection().slot).toBe('head')
    expect(selection().attachment).toBe('mesh')

    // 视口点回同一个 display 时调的就是这一句：kind 必须切回来，否则图片点不中
    selection().selectAttachment('head', 'mesh')
    expect(selection().kind).toBe('attachment')
    expect(selection().selectedObjects).toEqual([{ kind: 'display', slot: 'head', name: 'mesh' }])
  })

  it('选中没变化就不通知订阅者（拖拽中反复选中同一根骨骼不会打一串事件）', () => {
    let notified = 0
    const unsubscribe = useSelectionStore.subscribe(() => {
      notified += 1
    })

    selection().selectBone('armL')
    expect(notified).toBe(1)

    // 同一根骨骼、同样的顶点：语义没变化 → 不通知
    selection().selectBone('armL')
    expect(notified).toBe(1)

    selection().selectBone('armR')
    expect(notified).toBe(2)

    // 图片选中同理：写同一批内容只发一次
    selection().setPickedImages(['a.png'])
    expect(notified).toBe(3)
    selection().setPickedImages(['a.png'])
    expect(notified).toBe(3)

    unsubscribe()
  })

  it('wrapDegrees：把角度差收进 (-180, 180]，跨过 atan2 的 ±180° 断开处不会倒转一大圈', () => {
    expect(wrapDegrees(60)).toBe(60)
    expect(wrapDegrees(-45)).toBe(-45)
    // 170° → −170° 实际是 +20°：直接相减会得到 −340°，修完是 +20°
    expect(wrapDegrees(-170 - 170)).toBe(20)
    // 反向：−170° → 170° 实际是 −20°
    expect(wrapDegrees(170 - -170)).toBe(-20)
    expect(wrapDegrees(360 + 30)).toBe(30)
    expect(wrapDegrees(-360 - 30)).toBe(-30)
    expect(wrapDegrees(180)).toBe(-180)
  })

  it('nearestSelectedRoot：权重归给最近的被选祖先，父子同选时不会重复叠加父骨骼的增量', () => {
    // 0 → 1 → 2 一条链
    const bones = [{ parentIndex: -1 }, { parentIndex: 0 }, { parentIndex: 1 }]
    const both = new Set([0, 1])
    expect(nearestSelectedRoot(bones, 2, both)).toBe(1)
    expect(nearestSelectedRoot(bones, 1, both)).toBe(1)
    expect(nearestSelectedRoot(bones, 0, both)).toBe(0)
    // 只选父骨骼：整棵子树都归它（世界增量相同）
    expect(nearestSelectedRoot(bones, 2, new Set([0]))).toBe(0)
    // 没有任何被选祖先：这根权重不参与网格跟随
    expect(nearestSelectedRoot(bones, 2, new Set([9]))).toBeUndefined()
  })

  it('blendCarriedPoint：多根被拖骨骼的增量按顶点权重叠加，权重为 1 时刚性跟随', () => {
    const bind = { x: 10, y: 20 }
    const deltas = new Map<number, Float32Array>([
      [0, trs(4, 0, 0, 1, 1)],
      [3, trs(0, 8, 0, 1, 1)]
    ])
    // 只挂在 0 上的一半权重
    expect(blendCarriedPoint(bind, [{ root: 0, weight: 0.5 }], deltas)).toEqual({ x: 12, y: 20 })
    // 同时挂在两根选中骨上：各取一半，两个增量的中值
    const mixed = blendCarriedPoint(
      bind,
      [
        { root: 0, weight: 0.5 },
        { root: 3, weight: 0.5 }
      ],
      deltas
    )
    expect(mixed.x).toBeCloseTo(12)
    expect(mixed.y).toBeCloseTo(24)
    // 没有参与拖拽的权重：顶点原样不动
    expect(blendCarriedPoint(bind, [], deltas)).toEqual(bind)
    expect(blendCarriedPoint(bind, [{ root: 7, weight: 1 }], deltas)).toEqual(bind)
  })

})

describe('权重工具的目标骨骼（选顶点后仍要能看出在改哪根骨骼）', () => {
  const selection = () => useSelectionStore.getState()

  beforeEach(() => {
    useSelectionStore.getState().clear()
  })

  it('选了顶点之后 bones 被清空，但主选中骨骼仍在 —— 权重工具据此高亮', () => {
    selection().selectBone('armL')
    selection().select({ kind: 'attachment', slot: 'head', attachment: 'mesh', vertices: [3], vertex: 3 })

    const after = selection()
    // 前提：视口的 selectedBones 是按 kind === 'bone' 算的，所以这里已经空了（高亮会消失）
    expect(after.kind).toBe('attachment')
    expect(after.bones).toEqual([])
    // 但「正在改哪根骨骼」没变：paintAt / directTargets 读的就是它
    expect(after.bone).toBe('armL')
    expect(weightTargetBoneFor('weight', after)).toBe('armL')
  })

  it('只有权重工具把主选中骨骼当目标，其它工具返回空串（不额外高亮）', () => {
    expect(weightTargetBoneFor('select', { bone: 'armL' })).toBe('')
    expect(weightTargetBoneFor('ffd', { bone: 'armL' })).toBe('')
    expect(weightTargetBoneFor('weight', { bone: '' })).toBe('')
  })
})

describe('自动权重：热扩散 / 表面距离 / 直线距离', () => {
  // left 骨骼在下带下方，right 骨骼在上带上方
  const bones = [
    { name: 'left', ax: 0.3, ay: -0.3, bx: 0.5, by: -0.3 },
    { name: 'right', ax: 1.2, ay: 0.55, bx: 1.6, by: 0.55 }
  ]

  /**
   * 发夹形网格：上下两条平行的横带，只在**右端**连在一起。
   *
   * 左上角那个顶点（索引 8）在空间上离 left 骨骼很近，但要沿表面绕到右端再折回来才能到它 ——
   * 这正是「手臂贴着身体」「衣摆折回来叠在一起」的缩影：直线距离和表面距离会给出相反答案。
   */
  const setup = () => {
    const doc = createEmptyDocument('w')
    doc.bones.push(requireBone('root'), requireBone('left'), requireBone('right'))
    createRegionFromImage(doc, { image: 'x.png', bone: 'root', width: 100, height: 100, slotName: 's', attachmentName: 'a' })
    convertRegionToMesh(doc, 's', 'a', 1)
    const mesh = findAttachment(doc, 's', 'a')!
    const xs = [0, 1, 2, 3]
    const points: Array<{ x: number; y: number }> = []
    // 0..3 下带底边 / 4..7 下带顶边 / 8..11 上带底边 / 12..15 上带顶边
    for (const y of [0, 0.1, 0.25, 0.35]) for (const x of xs) points.push({ x, y })
    mesh.vertices = points.map((point) => ({ ...point, weights: [] }))
    const quad = (a: number, b: number, c: number, d: number): number[] => [a, b, c, a, c, d]
    mesh.triangles = [
      ...quad(0, 1, 5, 4),
      ...quad(1, 2, 6, 5),
      ...quad(2, 3, 7, 6),
      ...quad(8, 9, 13, 12),
      ...quad(9, 10, 14, 13),
      ...quad(10, 11, 15, 14),
      // 右端把上下两条带连起来（L3' — U3 — U3'）
      7, 11, 15
    ]
    mesh.uvs = points.flatMap((point) => [point.x / 3, point.y])
    mesh.bones = ['left', 'right']
    const samples = points.map((point, vertex) => ({ slot: 's', attachment: 'a', vertex, x: point.x, y: point.y }))
    return { doc, mesh, samples }
  }
  const weightOf = (
    mesh: { vertices: Array<{ weights: Array<{ bone: string; weight: number }> }> },
    index: number,
    bone: string
  ): number => mesh.vertices[index].weights.find((entry) => entry.bone === bone)?.weight ?? 0

  it('空间上贴着 left、沿表面却要绕到右端的顶点归 right（直线距离会判给 left）', () => {
    const near = setup()
    autoWeights(near.doc, near.samples, bones, { method: 'distance' })
    expect(weightOf(near.mesh, 8, 'left')).toBeGreaterThan(0.6)

    for (const method of ['geodesic', 'heat'] as const) {
      const fold = setup()
      autoWeights(fold.doc, fold.samples, bones, { method })
      expect(weightOf(fold.mesh, 8, 'left'), method).toBeLessThan(0.3)
      for (const vertex of fold.mesh.vertices) {
        expect(vertex.weights.reduce((sum, entry) => sum + entry.weight, 0)).toBeCloseTo(1, 5)
        expect(vertex.weights.length).toBeLessThanOrEqual(4)
      }
    }
  })

  it('热扩散的结果沿下带单调过渡（不会来回跳）', () => {
    const { doc, mesh, samples } = setup()
    autoWeights(doc, samples, bones, { method: 'heat' })
    // 下带底边 0→1→2→3 离 left 骨骼越来越远：权重单调不增
    for (let index = 0; index < 3; index++) {
      expect(weightOf(mesh, index, 'left'), `顶点 ${index}→${index + 1}`).toBeGreaterThanOrEqual(
        weightOf(mesh, index + 1, 'left') - 1e-6
      )
    }
    expect(weightOf(mesh, 0, 'left')).toBeGreaterThan(0.5)
    expect(weightOf(mesh, 15, 'left')).toBeLessThan(0.5)
  })

  it('同一份输入重算一次返回 0（结果稳定，面板据此提示「没有变化」）', () => {
    for (const method of ['heat', 'geodesic', 'distance'] as const) {
      const { doc, samples } = setup()
      expect(autoWeights(doc, samples, bones, { method }), method).toBeGreaterThan(0)
      expect(autoWeights(doc, samples, bones, { method }), method).toBe(0)
    }
  })

  it('网格断开的两块各归自己的骨骼（热扩散不会跨缝扩散）', () => {
    const doc = createEmptyDocument('w')
    doc.bones.push(requireBone('root'), requireBone('left'), requireBone('right'))
    createRegionFromImage(doc, { image: 'x.png', bone: 'root', width: 100, height: 100, slotName: 's', attachmentName: 'a' })
    convertRegionToMesh(doc, 's', 'a', 1)
    const mesh = findAttachment(doc, 's', 'a')!
    // 两块互不相连的三角形：左块在 x≈0，右块在 x≈2
    mesh.vertices = [
      { x: 0, y: 0, weights: [] },
      { x: 0.4, y: 0, weights: [] },
      { x: 0.4, y: 0.4, weights: [] },
      { x: 2, y: 0, weights: [] },
      { x: 2.4, y: 0, weights: [] },
      { x: 2.4, y: 0.4, weights: [] }
    ]
    mesh.triangles = [0, 1, 2, 3, 4, 5]
    mesh.uvs = mesh.vertices.flatMap((vertex) => [vertex.x / 3, vertex.y])
    mesh.bones = ['left', 'right']
    const samples = mesh.vertices.map((vertex, index) => ({
      slot: 's',
      attachment: 'a',
      vertex: index,
      x: vertex.x,
      y: vertex.y
    }))

    autoWeights(doc, samples, [
      { name: 'left', ax: 0.2, ay: -0.2, bx: 0.2, by: 0.2 },
      { name: 'right', ax: 2.2, ay: -0.2, bx: 2.2, by: 0.2 }
    ], { method: 'heat' })

    for (const index of [0, 1, 2]) {
      expect(mesh.vertices[index].weights.map((entry) => entry.bone)).toEqual(['left'])
    }
    for (const index of [3, 4, 5]) {
      expect(mesh.vertices[index].weights.map((entry) => entry.bone)).toEqual(['right'])
    }
  })

  it('没有骨骼或没有顶点样本时直接返回 0，一个顶点都不动', () => {
    const { doc, mesh, samples } = setup()
    expect(autoWeights(doc, samples, [])).toBe(0)
    expect(autoWeights(doc, [], bones)).toBe(0)
    for (const vertex of mesh.vertices) expect(vertex.weights).toEqual([])
  })

  it('样本指向不存在的附件 / 越界顶点时跳过，不写坏网格', () => {
    const { doc, mesh } = setup()
    const ghost = [{ slot: 's', attachment: 'nope', vertex: 0, x: 0, y: 0 }]
    const overflow = [{ slot: 's', attachment: 'a', vertex: 999, x: 0, y: 0 }]
    for (const method of ['heat', 'geodesic', 'distance'] as const) {
      expect(autoWeights(doc, ghost, bones, { method }), method).toBe(0)
      // 越界顶点内部会被算出一个结果，但写回时要被丢掉 —— 不能凭空给附件塞顶点
      expect(autoWeights(doc, overflow, bones, { method }), method).toBe(0)
    }
    expect(mesh.vertices).toHaveLength(16)
    for (const vertex of mesh.vertices) expect(vertex.weights).toEqual([])
  })

  it('只有一根骨骼时所有顶点都归它（权重 1）', () => {
    const only = [{ name: 'left', ax: 0.3, ay: -0.3, bx: 0.5, by: -0.3 }]
    for (const method of ['heat', 'geodesic', 'distance'] as const) {
      const { doc, mesh, samples } = setup()
      expect(autoWeights(doc, samples, only, { method }), method).toBeGreaterThan(0)
      for (const vertex of mesh.vertices) {
        expect(vertex.weights, method).toHaveLength(1)
        expect(vertex.weights[0].bone, method).toBe('left')
        expect(vertex.weights[0].weight, method).toBeCloseTo(1, 6)
      }
    }
  })

  it('零长度骨骼（起终点重合）不会算崩，三种口径都给出和为 1 的权重', () => {
    const dot = [{ name: 'dot', ax: 0.6, ay: 0.05, bx: 0.6, by: 0.05 }]
    for (const method of ['heat', 'geodesic', 'distance'] as const) {
      const { doc, mesh, samples } = setup()
      expect(autoWeights(doc, samples, dot, { method }), method).toBeGreaterThan(0)
      for (const vertex of mesh.vertices) {
        expect(vertex.weights.length, method).toBeGreaterThan(0)
        expect(vertex.weights.reduce((sum, entry) => sum + entry.weight, 0), method).toBeCloseTo(1, 5)
      }
    }
  })

  it('maxBones 上限 4：给 8 根骨骼也只留 4 根', () => {
    const { doc, mesh, samples } = setup()
    const many = Array.from({ length: 8 }, (_, index) => ({
      name: `b${index}`,
      ax: index * 0.4,
      ay: 0.6,
      bx: index * 0.4 + 0.2,
      by: 0.6
    }))
    autoWeights(doc, samples, many, { method: 'distance', maxBones: 99 })
    for (const vertex of mesh.vertices) {
      expect(vertex.weights.length).toBeLessThanOrEqual(4)
      expect(vertex.weights.reduce((sum, entry) => sum + entry.weight, 0)).toBeCloseTo(1, 5)
    }
  })

  it('falloff 传 0 或负数时按 1 兜底，权重仍是合法分布', () => {
    for (const method of ['heat', 'geodesic', 'distance'] as const) {
      const { doc, mesh, samples } = setup()
      autoWeights(doc, samples, bones, { method, falloff: -3 })
      for (const vertex of mesh.vertices) {
        expect(vertex.weights.reduce((sum, entry) => sum + entry.weight, 0), method).toBeCloseTo(1, 5)
        for (const entry of vertex.weights) expect(entry.weight, method).toBeGreaterThanOrEqual(0)
      }
    }
  })

  it('热扩散超出算力预算时退回表面距离，并且通过 onDegrade 说出来（不静默降级）', () => {
    const seen: Array<{ slot: string; attachment: string; vertices: number; triangles: number }> = []
    const heavy = setup()
    expect(
      autoWeights(heavy.doc, heavy.samples, bones, {
        method: 'heat',
        heatBudget: 0,
        onDegrade: (info) => seen.push(info)
      })
    ).toBeGreaterThan(0)
    // 每块网格只报一次，带上「为什么降级」的规模信息
    expect(seen).toEqual([
      { slot: 's', attachment: 'a', vertices: 16, triangles: Math.floor(heavy.mesh.triangles.length / 3) }
    ])
    // 降级后必须和直接用 geodesic 的结果逐顶点一致 —— 否则「退回」只是嘴上说说
    const explicit = setup()
    autoWeights(explicit.doc, explicit.samples, bones, { method: 'geodesic' })
    expect(heavy.mesh.vertices.map((vertex) => vertex.weights)).toEqual(
      explicit.mesh.vertices.map((vertex) => vertex.weights)
    )
  })

  it('预算充足时热扩散照常跑，不会误报降级', () => {
    const { doc, samples } = setup()
    let degraded = 0
    autoWeights(doc, samples, bones, {
      method: 'heat',
      onDegrade: () => {
        degraded++
      }
    })
    expect(degraded).toBe(0)
  })
})

describe('权重交换 / 复制粘贴（Spine 的 Swap、ctrl+C / ctrl+V）', () => {
  const setup = () => {
    const doc = createEmptyDocument('w')
    doc.bones.push(requireBone('root'), requireBone('arm'), requireBone('hand'))
    createRegionFromImage(doc, { image: 'x.png', bone: 'root', width: 100, height: 100, slotName: 's', attachmentName: 'a' })
    convertRegionToMesh(doc, 's', 'a', 1)
    const mesh = findAttachment(doc, 's', 'a')!
    mesh.bones = ['root', 'arm', 'hand']
    // 起点干净：convertRegionToMesh 会给每个顶点塞 {root: 1}，会干扰「改了几个顶点」的断言
    for (const vertex of mesh.vertices) vertex.weights = []
    return { doc, mesh }
  }
  const weightsAt = (mesh: { vertices: Array<{ weights: Array<{ bone: string; weight: number }> }> }, index: number) =>
    Object.fromEntries(mesh.vertices[index].weights.map((entry) => [entry.bone, entry.weight]))

  it('交换两根骨骼的权重', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'root', weight: 0.7 },
      { bone: 'arm', weight: 0.3 }
    ]

    expect(swapWeightBones(doc, 's', 'a', 'root', 'arm')).toBe(1)
    expect(weightsAt(mesh, 0)).toEqual({ arm: 0.7, root: 0.3 })
  })

  it('一根骨骼没有权重时，交换等于把权重整体挪过去', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [{ bone: 'root', weight: 1 }]

    expect(swapWeightBones(doc, 's', 'a', 'root', 'arm')).toBe(1)
    expect(weightsAt(mesh, 0)).toEqual({ arm: 1 })
  })

  it('同名的 / 没绑的 / 两边一样的一律不动作', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'root', weight: 0.5 },
      { bone: 'arm', weight: 0.5 }
    ]

    expect(swapWeightBones(doc, 's', 'a', 'root', 'root')).toBe(0)
    expect(swapWeightBones(doc, 's', 'a', 'root', 'nope')).toBe(0)
    expect(swapWeightBones(doc, 's', 'a', 'root', 'arm')).toBe(0)
  })

  it('复制按顺序粘贴；数量不一致只贴前面能对上的那些', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'root', weight: 0.6 },
      { bone: 'arm', weight: 0.4 }
    ]
    mesh.vertices[1].weights = [{ bone: 'arm', weight: 1 }]

    expect(copyVertexWeights(doc, 's', 'a', [0, 1])).toBe(2)
    expect(weightClipboardSize()).toBe(2)
    expect(pasteVertexWeights(doc, 's', 'a', [2, 3])).toBe(2)
    expect(weightsAt(mesh, 2)).toEqual({ root: 0.6, arm: 0.4 })
    expect(weightsAt(mesh, 3)).toEqual({ arm: 1 })

    // 只给一个目标顶点：只贴剪贴板的第一组
    expect(pasteVertexWeights(doc, 's', 'a', [1])).toBe(1)
    expect(weightsAt(mesh, 1)).toEqual({ root: 0.6, arm: 0.4 })
  })

  it('粘贴会丢掉目标网格没绑的骨骼，并重新归一', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [
      { bone: 'root', weight: 0.5 },
      { bone: 'hand', weight: 0.5 }
    ]
    mesh.vertices[2].weights = [{ bone: 'arm', weight: 1 }]
    copyVertexWeights(doc, 's', 'a', [0])

    mesh.bones = ['root']
    expect(pasteVertexWeights(doc, 's', 'a', [2])).toBe(1)
    expect(weightsAt(mesh, 2)).toEqual({ root: 1 })
  })

  it('剪贴板清空后粘贴不动作', () => {
    const { doc, mesh } = setup()
    mesh.vertices[0].weights = [{ bone: 'root', weight: 1 }]
    copyVertexWeights(doc, 's', 'a', [0])
    clearWeightClipboard()

    expect(weightClipboardSize()).toBe(0)
    mesh.vertices[1].weights = [{ bone: 'arm', weight: 1 }]
    expect(pasteVertexWeights(doc, 's', 'a', [1])).toBe(0)
  })
})

describe('Pose 工具多选拖骨骼：网格跟随覆盖所有选中骨骼', () => {
  /** root 下挂 a / b 两根骨；网格三个顶点分别只挂 a、只挂 b、各一半 */
  function weightedDoc() {
    const doc = createEmptyDocument('t')
    doc.bones.push(
      createAuthoringBone({ name: 'root' }),
      createAuthoringBone({ name: 'a', parent: 'root', localPosition: { x: -1, y: 0 } }),
      createAuthoringBone({ name: 'b', parent: 'root', localPosition: { x: 1, y: 0 } })
    )
    doc.slots.push(createAuthoringSlot({ name: 's', bone: 'root', attachment: 'm' }))
    doc.skins[0].slots.push({
      slot: 's',
      attachments: [
        createAuthoringAttachment({
          name: 'm',
          type: 'mesh',
          vertices: [
            { x: 0, y: 0, weights: [{ bone: 'a', weight: 1 }] },
            { x: 0, y: 0, weights: [{ bone: 'b', weight: 1 }] },
            {
              x: 0,
              y: 0,
              weights: [
                { bone: 'a', weight: 0.5 },
                { bone: 'b', weight: 0.5 }
              ]
            }
          ],
          uvs: [0, 0, 1, 0, 0, 1],
          triangles: [0, 1, 2]
        })
      ]
    })
    return doc
  }

  function hostFor(bundle: ReturnType<typeof buildRuntime>): ToolHost {
    return {
      scene: { runtime: bundle, setDocument: () => {}, refresh: () => {} },
      selection: { skin: 'default' },
      tools: { tool: 'pose' },
      mode: 'pose',
      time: 0,
      status: () => {}
    } as unknown as ToolHost
  }

  it('a / b 同时选中时，两者的蒙皮都跟着走，混合权重的顶点按权重叠加', () => {
    const doc = weightedDoc()
    useProjectStore.setState({ document: doc })
    const bundle = buildRuntime(doc, 'default')
    bundle.skeleton.setToSetupPose()
    bundle.skeleton.updateFk()
    const host = hostFor(bundle)

    // 拖拽开始：先按当前姿态抓快照（多选 = 两根骨骼都参与）
    const session = beginCarry(host, ['a', 'b'], {} as never)

    // 之后各走各的：a 右移 3、b 上移 2
    const indexA = bundle.boneIndex.a
    const indexB = bundle.boneIndex.b
    bundle.skeleton.localPos[indexA * 2] += 3
    bundle.skeleton.localPos[indexB * 2 + 1] += 2
    bundle.skeleton.updateFk()

    applyCarry(host, session)

    const mesh = useProjectStore.getState().document.skins[0].slots[0].attachments[0]
    // 只挂 a：整体右移 3；只挂 b：整体上移 2；各一半：取两者的一半
    expect(mesh.vertices[0].x).toBeCloseTo(3)
    expect(mesh.vertices[0].y).toBeCloseTo(0)
    expect(mesh.vertices[1].x).toBeCloseTo(0)
    expect(mesh.vertices[1].y).toBeCloseTo(2)
    expect(mesh.vertices[2].x).toBeCloseTo(1.5)
    expect(mesh.vertices[2].y).toBeCloseTo(1)
  })

  it('只选一根时其余骨骼影响的顶点完全不动（与改造前一致）', () => {
    const doc = weightedDoc()
    useProjectStore.setState({ document: doc })
    const bundle = buildRuntime(doc, 'default')
    bundle.skeleton.setToSetupPose()
    bundle.skeleton.updateFk()
    const host = hostFor(bundle)

    const session = beginCarry(host, ['a'], {} as never)
    const indexA = bundle.boneIndex.a
    bundle.skeleton.localPos[indexA * 2] += 3
    bundle.skeleton.updateFk()

    applyCarry(host, session)

    const mesh = useProjectStore.getState().document.skins[0].slots[0].attachments[0]
    // 只挂 a 的顶点跟着走；只挂 b 的原样不动；各一半的走一半
    expect(mesh.vertices[0].x).toBeCloseTo(3)
    expect(mesh.vertices[1].x).toBeCloseTo(0)
    expect(mesh.vertices[1].y).toBeCloseTo(0)
    expect(mesh.vertices[2].x).toBeCloseTo(1.5)
    expect(mesh.vertices[2].y).toBeCloseTo(0)
  })
})

