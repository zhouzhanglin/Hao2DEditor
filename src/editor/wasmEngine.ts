import { setFkSolver, solveFkInJavaScript, type FkBone } from '@core/math/fk'
import { setPoseWorkspaceFactory, type PoseWorkspace } from '@core/math/poseWorkspace'
import { setBezierEvaluator } from '@core/anim/interpolation'
import { packMaxRectsInJavaScript, setAtlasPacker, type PackOptions } from '@core/atlas/packer'
import { materialIndexOf } from '@core/model/asset'
import type { RuntimeAsset, RuntimeMaps } from '@core/model/asset'
import type { Skeleton } from '@core/model/skeleton'
import type { RGBA } from '@core/model/types'
import type { ClipPolygon } from '@core/skin/clipping'
import type { MeshBuildResult, NestAnchor } from '@core/skin/meshBuilder'
import { setMeshSceneFactory, type MeshScene } from '@core/skin/meshWorkspace'
import {
  setAutoWeightKernel,
  type AutoWeightPlan,
  type AutoWeightPlanGroup,
  type AutoWeightPlanEntry,
  type AutoWeightRequest
} from '@core/mesh/autoWeightsWorkspace'
import {
  setAutoMeshKernel,
  type AutoMeshKernelInput,
  type AutoMeshKernelResult
} from '@core/mesh/autoMeshWorkspace'
import {
  setWeightPackKernel,
  type WeightPackRequest,
  type WeightPackResult
} from '@core/codec/weightCompileWorkspace'
import engineUrl from '../generated/hao2d_engine.wasm?url'

interface WasmEngine {
  memory: WebAssembly.Memory
  reserve_pose(count: number): void
  bones_ptr(): number
  local_ptr(): number
  world_ptr(): number
  update_pose(start: number): void
  pose_create(count: number): number
  pose_destroy(handle: number): void
  pose_bones_ptr(handle: number): number
  pose_local_pos_ptr(handle: number): number
  pose_local_rot_ptr(handle: number): number
  pose_local_scale_ptr(handle: number): number
  pose_local_shear_ptr(handle: number): number
  pose_world_ptr(handle: number): number
  pose_world_rot_ptr(handle: number): number
  pose_world_scale_ptr(handle: number): number
  pose_update(handle: number, start: number): void
  atlas_items(count: number): number
  pack_atlas(max: number, initial: number, padding: number, border: number, trim: number): void
  atlas_pages_ptr(): number
  atlas_pages_len(): number
  atlas_placements_ptr(): number
  atlas_placements_len(): number
  atlas_failed_ptr(): number
  atlas_failed_len(): number
  curve_percent(x1: number, y1: number, x2: number, y2: number, percent: number): number
  mesh_scene_upload(len: number): number
  mesh_scene_create(len: number): number
  mesh_scene_destroy(handle: number): void
  mesh_scene_meta_ptr(handle: number): number
  mesh_scene_draw_order_ptr(handle: number): number
  mesh_scene_slot_visible_ptr(handle: number): number
  mesh_scene_slot_display_ptr(handle: number): number
  mesh_scene_slot_colors_ptr(handle: number): number
  mesh_scene_deform_meta_ptr(handle: number): number
  mesh_scene_world_ptr(handle: number): number
  mesh_scene_deform_prepare(handle: number, total: number): number
  mesh_scene_build(
    handle: number,
    poseHandle: number,
    tintR: number,
    tintG: number,
    tintB: number,
    tintA: number,
    isolateSlot: number,
    isolateDisplay: number
  ): void
  auto_weights_upload(len: number): number
  auto_weights_run(len: number): number
  auto_weights_meta_ptr(): number
  auto_weights_groups_ptr(): number
  auto_weights_vertex_ptr(): number
  auto_weights_count_ptr(): number
  auto_weights_bones_ptr(): number
  auto_weights_weights_ptr(): number
  auto_mesh_upload(len: number): number
  auto_mesh_run(
    width: number,
    height: number,
    threshold: number,
    limit: number,
    divisions: number,
    maxVertices: number,
    sizeX: number,
    sizeY: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number
  ): number
  auto_mesh_meta_ptr(): number
  auto_mesh_vertices_ptr(): number
  auto_mesh_uvs_ptr(): number
  auto_mesh_triangles_ptr(): number
  auto_mesh_edges_ptr(): number
  auto_mesh_coverage(): number
  weight_pack_upload(len: number): number
  weight_pack_run(len: number): number
  weight_pack_bones_ptr(): number
  weight_pack_values_ptr(): number
}

let activeEngine: WasmEngine | null = null
let activeBuffer: ArrayBuffer | null = null
const poseWorkspaces = new Set<WasmPoseWorkspace>()
const meshScenes = new Set<WasmMeshScene>()
const releaseRegistry =
  typeof FinalizationRegistry === 'undefined'
    ? null
    : new FinalizationRegistry<{ engine: WasmEngine; handle: number }>(({ engine, handle }) => {
        try {
          engine.pose_destroy(handle)
        } catch {
          // The owning instance may already be gone; nothing useful to do during GC.
        }
      })
const meshReleaseRegistry =
  typeof FinalizationRegistry === 'undefined'
    ? null
    : new FinalizationRegistry<{ engine: WasmEngine; handle: number }>(({ engine, handle }) => {
        try {
          engine.mesh_scene_destroy(handle)
        } catch {
          // The owning instance may already be gone; nothing useful to do during GC.
        }
      })

/**
 * WASM memory grow 会让旧的 TypedArray 视图 detach。任何可能扩容的引擎调用之后
 * 都必须检查 buffer 是否换过；换过就刷新所有仍存活的 workspace 视图。
 */
function syncMemoryViews(): void {
  if (!activeEngine) return
  const buffer = activeEngine.memory.buffer
  if (buffer === activeBuffer) return
  activeBuffer = buffer
  for (const workspace of [...poseWorkspaces]) workspace.refresh()
  for (const scene of [...meshScenes]) scene.refreshViews()
}

class WasmPoseWorkspace implements PoseWorkspace {
  readonly wasmHandle: number
  localPos!: Float32Array
  localRot!: Float32Array
  localScale!: Float32Array
  localShear!: Float32Array
  world!: Float32Array
  worldRot!: Float32Array
  worldScale!: Float32Array
  onRefresh?: (workspace: PoseWorkspace) => void

  private readonly engine: WasmEngine
  private readonly handle: number
  private readonly count: number
  private readonly registryToken: object
  private disposed = false

  constructor(engine: WasmEngine, bones: readonly FkBone[], count: number) {
    this.engine = engine
    this.count = count
    this.handle = engine.pose_create(count)
    this.wasmHandle = this.handle
    this.registryToken = {}
    releaseRegistry?.register(this, { engine, handle: this.handle }, this.registryToken)
    if (count > 0) {
      const hierarchy = new Int32Array(engine.memory.buffer, engine.pose_bones_ptr(this.handle), count * 3)
      for (let index = 0; index < count; index++) {
        const bone = bones[index]
        hierarchy[index * 3] = bone.parentIndex
        hierarchy[index * 3 + 1] = Number(bone.inheritRotation)
        hierarchy[index * 3 + 2] = Number(bone.inheritScale)
      }
    }
    this.refresh()
  }

  refresh(): void {
    if (this.disposed) return
    const { engine, handle, count } = this
    const buffer = engine.memory.buffer
    this.localPos = new Float32Array(buffer, engine.pose_local_pos_ptr(handle), count * 2)
    this.localRot = new Float32Array(buffer, engine.pose_local_rot_ptr(handle), count)
    this.localScale = new Float32Array(buffer, engine.pose_local_scale_ptr(handle), count * 2)
    this.localShear = new Float32Array(buffer, engine.pose_local_shear_ptr(handle), count * 2)
    this.world = new Float32Array(buffer, engine.pose_world_ptr(handle), count * 16)
    this.worldRot = new Float32Array(buffer, engine.pose_world_rot_ptr(handle), count)
    this.worldScale = new Float32Array(buffer, engine.pose_world_scale_ptr(handle), count * 2)
    this.onRefresh?.(this)
  }

  update(start: number): void {
    if (this.disposed) return
    this.engine.pose_update(this.handle, Math.max(0, start))
    syncMemoryViews()
  }

  destroy(): void {
    if (this.disposed) return
    this.disposed = true
    poseWorkspaces.delete(this)
    releaseRegistry?.unregister(this.registryToken)
    try {
      this.engine.pose_destroy(this.handle)
    } catch {
      // already released by a previous engine reset
    }
  }
}


class ByteWriter {
  private readonly chunks: Uint8Array[] = []
  private length = 0
  private readonly scratch = new ArrayBuffer(8)
  private readonly view = new DataView(this.scratch)

  private push(bytes: Uint8Array): void {
    this.chunks.push(bytes)
    this.length += bytes.length
  }

  u32(value: number): void {
    this.view.setUint32(0, value >>> 0, true)
    this.push(new Uint8Array(this.scratch.slice(0, 4)))
  }

  i32(value: number): void {
    this.view.setInt32(0, value | 0, true)
    this.push(new Uint8Array(this.scratch.slice(0, 4)))
  }

  f64(value: number): void {
    this.view.setFloat64(0, value, true)
    this.push(new Uint8Array(this.scratch.slice(0, 8)))
  }

  f32Array(values: Float32Array): void {
    if (values.length === 0) return
    this.push(new Uint8Array(values.buffer, values.byteOffset, values.byteLength))
  }

  i32Array(values: Int32Array): void {
    if (values.length === 0) return
    this.push(new Uint8Array(values.buffer, values.byteOffset, values.byteLength))
  }

  u32Array(values: Uint32Array): void {
    if (values.length === 0) return
    this.push(new Uint8Array(values.buffer, values.byteOffset, values.byteLength))
  }

  f64Array(values: Float64Array): void {
    if (values.length === 0) return
    this.push(new Uint8Array(values.buffer, values.byteOffset, values.byteLength))
  }

  u32Numbers(values: readonly number[]): void {
    if (values.length === 0) return
    const array = new Uint32Array(values.length)
    for (let i = 0; i < values.length; i++) array[i] = values[i] >>> 0
    this.push(new Uint8Array(array.buffer))
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.length)
    let offset = 0
    for (const chunk of this.chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  }
}

interface AttachmentMeta {
  name: string
  armatureName: string
}

interface EncodedMeshScene {
  bytes: Uint8Array
  attachmentMeta: AttachmentMeta[]
  slotCount: number
  boneCount: number
}

function encodeMeshScene(asset: RuntimeAsset, maps: RuntimeMaps): EncodedMeshScene {
  const slotIndexByName = new Map<string, number>()
  for (let i = 0; i < asset.slots.length; i++) slotIndexByName.set(asset.slots[i].name, i)

  const slots: Array<{ boneIndex: number; blendMode: number; attStart: number; attCount: number }> = []
  const records: Array<{ attachment: RuntimeAsset['skins'][number]['slots'][number]['attachments'][number]; material: number; meta: AttachmentMeta }> = []
  for (let si = 0; si < asset.slots.length; si++) {
    const start = records.length
    const k = maps.skinOfSlot[si]
    if (k >= 0) {
      const skinSlot = maps.skinArr[k]
      const attachments = skinSlot.attachments
      const resolved = maps.resolved[si]
      for (let di = 0; di < attachments.length; di++) {
        const original = attachments[di]
        const effective = resolved?.[di] ?? original
        records.push({
          attachment: effective,
          material: materialIndexOf(asset, original.textureName),
          meta: { name: effective.name, armatureName: effective.subArmature }
        })
      }
    }
    slots.push({
      boneIndex: asset.slots[si].boneIndex,
      blendMode: asset.slots[si].blendMode,
      attStart: start,
      attCount: records.length - start
    })
  }

  const writer = new ByteWriter()
  writer.u32(0x4853454d)
  writer.u32(1)
  writer.u32(asset.slots.length)
  writer.u32(records.length)
  writer.u32(asset.bones.length)
  writer.u32(asset.bindposes.length)
  for (const slot of slots) {
    writer.i32(slot.boneIndex)
    writer.i32(slot.blendMode)
    writer.u32(slot.attStart)
    writer.u32(slot.attCount)
  }
  writer.f32Array(asset.bindposes)

  for (const record of records) {
    const a = record.attachment
    writer.u32(a.type)
    writer.i32(record.material)
    writer.f64(a.position.x)
    writer.f64(a.position.y)
    writer.f64(a.rotation)
    writer.f64(a.scale.x)
    writer.f64(a.scale.y)
    writer.f64(a.size.x)
    writer.f64(a.size.y)
    writer.f64(a.contentOffset.x)
    writer.f64(a.contentOffset.y)
    writer.f64(a.color.r)
    writer.f64(a.color.g)
    writer.f64(a.color.b)
    writer.f64(a.color.a)
    const pointCount = Math.floor(a.vertices.length / 2)
    const weights = a.weights
    const weighted = weights.length === pointCount && pointCount > 0
    writer.u32((a.ffdInBoneSpace ? 1 : 0) | (weighted ? 2 : 0))
    writer.u32(a.vertices.length)
    writer.u32(a.uvs.length)
    writer.u32(a.triangles.length)
    const endSlot = a.clipEndSlot ? (slotIndexByName.get(a.clipEndSlot) ?? -1) : -1
    writer.i32(endSlot)
    writer.u32((a.clipInverse ? 1 : 0) | (a.clipConvex ? 2 : 0))
    writer.f32Array(a.vertices)
    writer.f32Array(a.uvs)
    writer.u32Numbers(a.triangles)
    if (weighted) {
      const bones = new Int32Array(pointCount * 4)
      const values = new Float64Array(pointCount * 12)
      for (let i = 0; i < pointCount; i++) {
        const w = weights[i]
        const bo = i * 4
        bones[bo] = w.b0
        bones[bo + 1] = w.b1
        bones[bo + 2] = w.b2
        bones[bo + 3] = w.b3
        const vo = i * 12
        values[vo] = w.lx0
        values[vo + 1] = w.ly0
        values[vo + 2] = w.lx1
        values[vo + 3] = w.ly1
        values[vo + 4] = w.lx2
        values[vo + 5] = w.ly2
        values[vo + 6] = w.lx3
        values[vo + 7] = w.ly3
        values[vo + 8] = w.w0
        values[vo + 9] = w.w1
        values[vo + 10] = w.w2
        values[vo + 11] = w.w3
      }
      writer.i32Array(bones)
      writer.f64Array(values)
    }
  }

  return {
    bytes: writer.finish(),
    attachmentMeta: records.map((record) => record.meta),
    slotCount: asset.slots.length,
    boneCount: asset.bones.length
  }
}

const MESH_META_LEN = 27

type TypedArray = Float32Array | Float64Array | Int32Array | Uint32Array
type TypedArrayCtor<T extends TypedArray> = new (
  buffer: ArrayBuffer,
  byteOffset: number,
  length: number
) => T

interface ViewCache {
  buffer: ArrayBuffer | null
  ptr: number
  length: number
  view: TypedArray | null
}

const EMPTY_F32 = new Float32Array(0)
const EMPTY_F64 = new Float64Array(0)
const EMPTY_I32 = new Int32Array(0)
const EMPTY_U32 = new Uint32Array(0)

function encodeAutoWeightRequest(request: AutoWeightRequest): Uint8Array {
  const writer = new ByteWriter()
  const method = request.method === 'heat' ? 0 : request.method === 'geodesic' ? 1 : 2
  writer.u32(method)
  writer.f64(request.falloff)
  writer.u32(request.maxBones)
  writer.f64(request.heatBudget)
  writer.u32(request.bones.length)
  const bonesFlat = new Float64Array(request.bones.length * 4)
  for (let i = 0; i < request.bones.length; i++) {
    const bone = request.bones[i]
    const offset = i * 4
    bonesFlat[offset] = bone.ax
    bonesFlat[offset + 1] = bone.ay
    bonesFlat[offset + 2] = bone.bx
    bonesFlat[offset + 3] = bone.by
  }
  writer.f64Array(bonesFlat)
  writer.u32(request.groups.length)
  for (const group of request.groups) {
    const count = group.vertices.length
    writer.u32(count)
    writer.i32Array(Int32Array.from(group.vertices))
    writer.f64Array(Float64Array.from(group.xs))
    writer.f64Array(Float64Array.from(group.ys))
    writer.u32(group.triangles.length)
    writer.i32Array(Int32Array.from(group.triangles))
  }
  return writer.finish()
}

function runAutoWeightsKernel(engine: WasmEngine, request: AutoWeightRequest): AutoWeightPlan | null {
  const bytes = encodeAutoWeightRequest(request)
  const uploadPtr = engine.auto_weights_upload(bytes.byteLength)
  syncMemoryViews()
  new Uint8Array(engine.memory.buffer, uploadPtr, bytes.byteLength).set(bytes)
  const ok = engine.auto_weights_run(bytes.byteLength)
  syncMemoryViews()
  if (!ok) return null
  const memory = engine.memory.buffer
  const meta = new Uint32Array(memory, engine.auto_weights_meta_ptr(), 2)
  const groupCount = meta[0]
  const totalResults = meta[1]
  const groupsMeta =
    groupCount === 0 ? EMPTY_U32 : new Uint32Array(memory, engine.auto_weights_groups_ptr(), groupCount * 5)
  const vertices =
    totalResults === 0 ? EMPTY_I32 : new Int32Array(memory, engine.auto_weights_vertex_ptr(), totalResults)
  const counts =
    totalResults === 0 ? EMPTY_U32 : new Uint32Array(memory, engine.auto_weights_count_ptr(), totalResults)
  const bones =
    totalResults === 0 ? EMPTY_I32 : new Int32Array(memory, engine.auto_weights_bones_ptr(), totalResults * 4)
  const weights =
    totalResults === 0
      ? EMPTY_F64
      : new Float64Array(memory, engine.auto_weights_weights_ptr(), totalResults * 4)
  const groups: AutoWeightPlanGroup[] = new Array(groupCount)
  for (let g = 0; g < groupCount; g++) {
    const offset = g * 5
    const start = groupsMeta[offset + 3]
    const count = groupsMeta[offset + 4]
    const entries: AutoWeightPlanEntry[] = new Array(count)
    for (let k = 0; k < count; k++) {
      const r = start + k
      const entryCount = counts[r]
      const entryBones = new Array<number>(entryCount)
      const entryWeights = new Array<number>(entryCount)
      for (let b = 0; b < entryCount; b++) {
        entryBones[b] = bones[r * 4 + b]
        entryWeights[b] = weights[r * 4 + b]
      }
      entries[k] = { vertex: vertices[r], bones: entryBones, weights: entryWeights }
    }
    groups[g] = {
      degraded: groupsMeta[offset] !== 0,
      vertexCount: groupsMeta[offset + 1],
      triangleCount: groupsMeta[offset + 2],
      entries
    }
  }
  return { groups }
}

function runAutoMeshKernel(engine: WasmEngine, input: AutoMeshKernelInput): AutoMeshKernelResult {
  const alpha = input.mask.alpha
  const uploadPtr = engine.auto_mesh_upload(alpha.byteLength)
  syncMemoryViews()
  new Uint8Array(engine.memory.buffer, uploadPtr, alpha.byteLength).set(alpha)
  const ok = engine.auto_mesh_run(
    input.mask.width,
    input.mask.height,
    input.threshold,
    input.limit,
    input.divisions,
    input.maxVertices,
    input.size.x,
    input.size.y,
    input.uvRect.u0,
    input.uvRect.v0,
    input.uvRect.u1,
    input.uvRect.v1
  )
  syncMemoryViews()
  if (!ok) return { status: 'empty' }
  const memory = engine.memory.buffer
  const meta = new Uint32Array(memory, engine.auto_mesh_meta_ptr(), 5)
  const vertexCount = meta[0]
  const triangleCount = meta[1]
  const hull = meta[2]
  const maskWidth = meta[3]
  const maskHeight = meta[4]
  const coverage = engine.auto_mesh_coverage()
  const verticesFlat =
    vertexCount === 0 ? EMPTY_F64 : new Float64Array(memory, engine.auto_mesh_vertices_ptr(), vertexCount * 2)
  const uvsFlat =
    vertexCount === 0 ? EMPTY_F64 : new Float64Array(memory, engine.auto_mesh_uvs_ptr(), vertexCount * 2)
  const trianglesFlat =
    triangleCount === 0 ? EMPTY_U32 : new Uint32Array(memory, engine.auto_mesh_triangles_ptr(), triangleCount)
  const edgesFlat =
    vertexCount === 0 ? EMPTY_U32 : new Uint32Array(memory, engine.auto_mesh_edges_ptr(), vertexCount)
  const vertices = new Array<{ x: number; y: number }>(vertexCount)
  for (let i = 0; i < vertexCount; i++) {
    vertices[i] = { x: verticesFlat[i * 2], y: verticesFlat[i * 2 + 1] }
  }
  return {
    status: 'mesh',
    mesh: {
      vertices,
      uvs: Array.from(uvsFlat),
      triangles: Array.from(trianglesFlat),
      edges: Array.from(edgesFlat),
      hull,
      mask: { width: maskWidth, height: maskHeight, coverage }
    }
  }
}

function encodeWeightPackRequest(request: WeightPackRequest): Uint8Array {
  const writer = new ByteWriter()
  const vertexCount = request.counts.length
  writer.u32(vertexCount)
  writer.i32(request.slotBone)
  writer.u32(request.bindposes.length)
  writer.f32Array(request.bindposes)
  writer.f32Array(request.localMatrix)
  writer.f64Array(request.vertices)
  writer.u32(request.boneIndices.length)
  writer.u32Array(request.counts)
  writer.i32Array(request.boneIndices)
  writer.f64Array(request.weights)
  return writer.finish()
}

function runWeightPackKernel(engine: WasmEngine, request: WeightPackRequest): WeightPackResult | null {
  const vertexCount = request.counts.length
  const bytes = encodeWeightPackRequest(request)
  const uploadPtr = engine.weight_pack_upload(bytes.byteLength)
  syncMemoryViews()
  new Uint8Array(engine.memory.buffer, uploadPtr, bytes.byteLength).set(bytes)
  const ok = engine.weight_pack_run(bytes.byteLength)
  syncMemoryViews()
  if (!ok) return null
  if (vertexCount === 0) return { bones: EMPTY_I32, values: EMPTY_F64 }
  const memory = engine.memory.buffer
  return {
    bones: new Int32Array(memory, engine.weight_pack_bones_ptr(), vertexCount * 4),
    values: new Float64Array(memory, engine.weight_pack_values_ptr(), vertexCount * 12)
  }
}

class WasmMeshScene implements MeshScene {
  private readonly engine: WasmEngine
  private readonly handle: number
  private readonly slotCount: number
  private readonly boneCount: number
  private readonly attachmentMeta: AttachmentMeta[]
  private readonly registryToken: object
  private readonly ptrMeta: number
  private readonly ptrDrawOrder: number
  private readonly ptrSlotVisible: number
  private readonly ptrSlotDisplay: number
  private readonly ptrSlotColors: number
  private readonly ptrDeformMeta: number
  private readonly ptrWorld: number

  private disposed = false
  private hadWeighted = false
  private viewBuffer: ArrayBuffer | null = null
  private drawOrderView!: Int32Array
  private slotVisibleView!: Uint8Array
  private slotDisplayView!: Int32Array
  private slotColorsView!: Float64Array
  private deformMetaView!: Int32Array
  private worldView!: Float32Array
  private metaView: Uint32Array | null = null
  private readonly viewCaches = new Map<string, ViewCache>()

  private readonly result: MeshBuildResult = {
    positions: EMPTY_F32,
    uvs: EMPTY_F32,
    colors: EMPTY_F32,
    sourceSlot: EMPTY_I32,
    sourceVertex: EMPTY_I32,
    vertexCount: 0,
    groups: [],
    nestAnchors: [],
    clipPolygons: [],
    vertexClip: EMPTY_I32,
    bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 }
  }

  constructor(engine: WasmEngine, asset: RuntimeAsset, maps: RuntimeMaps) {
    this.engine = engine
    const encoded = encodeMeshScene(asset, maps)
    this.slotCount = encoded.slotCount
    this.boneCount = encoded.boneCount
    this.attachmentMeta = encoded.attachmentMeta
    const uploadPtr = engine.mesh_scene_upload(encoded.bytes.byteLength)
    syncMemoryViews()
    new Uint8Array(engine.memory.buffer, uploadPtr, encoded.bytes.byteLength).set(encoded.bytes)
    this.handle = engine.mesh_scene_create(encoded.bytes.byteLength)
    if (!this.handle) throw new Error('WASM mesh scene creation failed')
    syncMemoryViews()
    this.registryToken = {}
    meshReleaseRegistry?.register(this, { engine, handle: this.handle }, this.registryToken)
    this.ptrMeta = engine.mesh_scene_meta_ptr(this.handle)
    this.ptrDrawOrder = engine.mesh_scene_draw_order_ptr(this.handle)
    this.ptrSlotVisible = engine.mesh_scene_slot_visible_ptr(this.handle)
    this.ptrSlotDisplay = engine.mesh_scene_slot_display_ptr(this.handle)
    this.ptrSlotColors = engine.mesh_scene_slot_colors_ptr(this.handle)
    this.ptrDeformMeta = engine.mesh_scene_deform_meta_ptr(this.handle)
    this.ptrWorld = engine.mesh_scene_world_ptr(this.handle)
    this.refreshViews()
  }

  get hadWeightedMesh(): boolean {
    return this.hadWeighted
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  refreshViews(): void {
    if (this.disposed) return
    const buffer = this.engine.memory.buffer
    this.viewBuffer = buffer
    this.metaView = null
    const slotCount = this.slotCount
    const boneCount = this.boneCount
    this.drawOrderView =
      slotCount === 0 ? new Int32Array(0) : new Int32Array(buffer, this.ptrDrawOrder, slotCount)
    this.slotVisibleView =
      slotCount === 0 ? new Uint8Array(0) : new Uint8Array(buffer, this.ptrSlotVisible, slotCount)
    this.slotDisplayView =
      slotCount === 0 ? new Int32Array(0) : new Int32Array(buffer, this.ptrSlotDisplay, slotCount)
    this.slotColorsView =
      slotCount === 0
        ? new Float64Array(0)
        : new Float64Array(buffer, this.ptrSlotColors, slotCount * 4)
    this.deformMetaView =
      slotCount === 0
        ? new Int32Array(0)
        : new Int32Array(buffer, this.ptrDeformMeta, slotCount * 3)
    this.worldView =
      boneCount === 0
        ? new Float32Array(0)
        : new Float32Array(buffer, this.ptrWorld, boneCount * 16)
  }

  private view<T extends TypedArray>(
    Ctor: TypedArrayCtor<T>,
    key: string,
    buffer: ArrayBuffer,
    ptr: number,
    length: number
  ): T {
    let cache = this.viewCaches.get(key)
    if (!cache) {
      cache = { buffer: null, ptr: 0, length: 0, view: null }
      this.viewCaches.set(key, cache)
    }
    if (cache.buffer === buffer && cache.ptr === ptr && cache.length === length && cache.view) {
      return cache.view as T
    }
    const view = new Ctor(buffer, length === 0 ? 0 : ptr, length)
    cache.buffer = buffer
    cache.ptr = ptr
    cache.length = length
    cache.view = view
    return view
  }

  private viewFloat64(key: string, buffer: ArrayBuffer, ptr: number, length: number): Float64Array {
    return this.view(Float64Array, key, buffer, ptr, length)
  }

  build(skeleton: Skeleton, tint: RGBA, isolateSlot: number, isolateDisplay: number): MeshBuildResult {
    if (this.disposed) throw new Error('WASM mesh scene already disposed')
    const engine = this.engine
    const slotCount = this.slotCount

    let deformTotal = 0
    for (let i = 0; i < slotCount; i++) {
      const array = skeleton.deformOffsets[i]
      if (array) deformTotal += array.length
    }
    let deformData: Float64Array | null = null
    if (deformTotal > 0) {
      const ptr = engine.mesh_scene_deform_prepare(this.handle, deformTotal)
      syncMemoryViews()
      deformData = new Float64Array(engine.memory.buffer, ptr, deformTotal)
    }

    const buffer = engine.memory.buffer
    if (this.viewBuffer !== buffer) this.refreshViews()
    this.drawOrderView.set(skeleton.drawOrder)
    this.slotVisibleView.set(skeleton.slotVisible)
    this.slotDisplayView.set(skeleton.slotDisplayIndex)
    for (let i = 0; i < slotCount; i++) {
      const color = skeleton.slotColors[i]
      const o = i * 4
      this.slotColorsView[o] = color.r
      this.slotColorsView[o + 1] = color.g
      this.slotColorsView[o + 2] = color.b
      this.slotColorsView[o + 3] = color.a
    }
    let deformOffset = 0
    for (let i = 0; i < slotCount; i++) {
      const m = i * 3
      const array = skeleton.deformOffsets[i]
      this.deformMetaView[m] = skeleton.deformOffsetBase[i] | 0
      if (array && array.length > 0 && deformData) {
        this.deformMetaView[m + 1] = deformOffset
        this.deformMetaView[m + 2] = array.length
        for (let j = 0; j < array.length; j++) deformData[deformOffset + j] = array[j]
        deformOffset += array.length
      } else {
        this.deformMetaView[m + 1] = -1
        this.deformMetaView[m + 2] = 0
      }
    }

    const poseHandle = skeleton.wasmPoseHandle
    if (!poseHandle) {
      if (this.worldView.length === skeleton.world.length) this.worldView.set(skeleton.world)
      else {
        const count = Math.min(this.worldView.length, skeleton.world.length)
        for (let i = 0; i < count; i++) this.worldView[i] = skeleton.world[i]
      }
    }

    engine.mesh_scene_build(
      this.handle,
      poseHandle,
      tint.r,
      tint.g,
      tint.b,
      tint.a,
      isolateSlot,
      isolateDisplay
    )
    syncMemoryViews()
    return this.readResult()
  }

  private readResult(): MeshBuildResult {
    const buffer = this.engine.memory.buffer
    if (!this.metaView || this.metaView.buffer !== buffer) {
      this.metaView = new Uint32Array(buffer, this.ptrMeta, MESH_META_LEN)
    }
    const meta = this.metaView
    const vertexCount = meta[0]
    const groupCount = meta[1]
    const anchorCount = meta[2]
    const clipCount = meta[3]
    this.hadWeighted = meta[4] !== 0
    const capacity = meta[5]
    const indexRevision = meta[6]
    const indicesLen = meta[8]
    const clipPointsLen = meta[9]
    const clipPiecesLen = meta[10]
    const clipPieceCount = meta[11]

    const result = this.result
    result.vertexCount = vertexCount
    result.indexRevision = indexRevision
    result.positions = this.view(Float32Array, 'positions', buffer, meta[12], capacity * 2)
    result.uvs = this.view(Float32Array, 'uvs', buffer, meta[13], capacity * 2)
    result.colors = this.view(Float32Array, 'colors', buffer, meta[14], capacity * 4)
    result.sourceSlot = this.view(Int32Array, 'sourceSlot', buffer, meta[15], capacity)
    result.sourceVertex = this.view(Int32Array, 'sourceVertex', buffer, meta[16], capacity)
    result.vertexClip = this.view(Int32Array, 'vertexClip', buffer, meta[17], capacity)
    const indicesView = this.view(Uint32Array, 'indices', buffer, meta[18], indicesLen)
    const groupsMeta = this.view(Uint32Array, 'groupsMeta', buffer, meta[19], groupCount * 4)
    const groupColors = this.viewFloat64('groupsColor', buffer, meta[20], groupCount * 4)
    const anchorsMeta = this.view(Uint32Array, 'anchorsMeta', buffer, meta[21], anchorCount * 4)
    const clipMeta = this.view(Uint32Array, 'clipMeta', buffer, meta[22], clipCount * 6)
    const clipPieceMeta = this.view(Uint32Array, 'clipPieceMeta', buffer, meta[23], clipPieceCount * 2)
    const clipPoints = this.view(Float32Array, 'clipPoints', buffer, meta[24], clipPointsLen)
    const clipPieces = this.view(Float32Array, 'clipPieces', buffer, meta[25], clipPiecesLen)
    const boundsView = this.view(Float32Array, 'bounds', buffer, meta[26], 4)

    const groups = result.groups
    if (groups.length > groupCount) groups.length = groupCount
    for (let i = 0; i < groupCount; i++) {
      const m = i * 4
      const start = groupsMeta[m + 2]
      const count = groupsMeta[m + 3]
      let group = groups[i]
      if (!group) {
        group = { materialIndex: 0, blendMode: 0, color: { r: 0, g: 0, b: 0, a: 0 }, indices: EMPTY_U32, indexCount: 0 }
        groups[i] = group
      }
      group.materialIndex = groupsMeta[m] | 0
      group.blendMode = groupsMeta[m + 1] | 0
      const c = i * 4
      group.color.r = groupColors[c]
      group.color.g = groupColors[c + 1]
      group.color.b = groupColors[c + 2]
      group.color.a = groupColors[c + 3]
      group.indices = indicesView.subarray(start, start + count)
      group.indexCount = count
    }

    const anchors: NestAnchor[] = new Array(anchorCount)
    for (let i = 0; i < anchorCount; i++) {
      const m = i * 4
      const attachmentId = anchorsMeta[m + 1]
      const attachment = this.attachmentMeta[attachmentId]
      anchors[i] = {
        slotIndex: anchorsMeta[m] | 0,
        attachmentName: attachment?.name ?? '',
        armatureName: attachment?.armatureName ?? '',
        layer: anchorsMeta[m + 2],
        order: anchorsMeta[m + 3]
      }
    }
    result.nestAnchors = anchors

    const clipPolygons: ClipPolygon[] = new Array(clipCount)
    for (let i = 0; i < clipCount; i++) {
      const m = i * 6
      const flags = clipMeta[m + 1]
      const pointsStart = clipMeta[m + 2]
      const pointsLen = clipMeta[m + 3]
      const piecesStart = clipMeta[m + 4]
      const piecesLen = clipMeta[m + 5]
      const pieces: Float32Array[] = new Array(piecesLen)
      for (let p = 0; p < piecesLen; p++) {
        const pm = (piecesStart + p) * 2
        const offset = clipPieceMeta[pm]
        const length = clipPieceMeta[pm + 1]
        pieces[p] = clipPieces.subarray(offset, offset + length)
      }
      clipPolygons[i] = {
        points: clipPoints.subarray(pointsStart, pointsStart + pointsLen),
        endSlotIndex: clipMeta[m] | 0,
        inverse: (flags & 1) !== 0,
        convex: (flags & 2) !== 0,
        pieces
      }
    }
    result.clipPolygons = clipPolygons

    result.bounds.minX = boundsView[0]
    result.bounds.minY = boundsView[1]
    result.bounds.maxX = boundsView[2]
    result.bounds.maxY = boundsView[3]
    return result
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    meshScenes.delete(this)
    meshReleaseRegistry?.unregister(this.registryToken)
    try {
      this.engine.mesh_scene_destroy(this.handle)
    } catch {
      // already released by a previous engine reset
    }
  }
}

export function bindWasmEngine(instance: WebAssembly.Instance): void {
  const engine = instance.exports as unknown as WasmEngine
  // 测试可能在同一个进程里多次绑定新的 instance：旧 workspace 属于旧内存，不能再沿用。
  for (const workspace of [...poseWorkspaces]) workspace.destroy()
  poseWorkspaces.clear()
  for (const scene of [...meshScenes]) scene.dispose()
  meshScenes.clear()
  activeEngine = engine
  activeBuffer = engine.memory.buffer

  setBezierEvaluator(engine.curve_percent)
  setAtlasPacker((items, options: PackOptions = {}) => {
    const max = Math.max(64, options.maxSize ?? 2048)
    const initial = Math.max(16, Math.min(max, options.initialSize ?? 512))
    const padding = Math.max(0, options.padding ?? 2)
    const border = Math.max(0, options.border ?? 2)
    const queue = items.filter((item) => item.width > 0 && item.height > 0)
      .sort((a, b) => b.width * b.height - a.width * a.height || a.id.localeCompare(b.id))
    const valid = (number: number): boolean => Number.isInteger(number) && number >= 0 && number <= 0x3fffffff
    if (![max, initial, padding, border].every(valid) ||
      queue.some((item) => !valid(item.width) || !valid(item.height))) {
      return packMaxRectsInJavaScript(items, options)
    }
    const inputOffset = engine.atlas_items(queue.length)
    syncMemoryViews()
    const input = new Uint32Array(engine.memory.buffer, inputOffset, queue.length * 2)
    for (let index = 0; index < queue.length; index++) {
      input[index * 2] = queue[index].width
      input[index * 2 + 1] = queue[index].height
    }
    engine.pack_atlas(max, initial, padding, border, Number(options.trimPages ?? true))
    syncMemoryViews()
    const memory = engine.memory.buffer
    const pageCount = engine.atlas_pages_len()
    const packedPages = new Uint32Array(memory, engine.atlas_pages_ptr(), pageCount * 4)
    const pages = Array.from({ length: pageCount }, (_, index) => {
      const offset = index * 4
      const [width, height, usedWidth, usedHeight] = packedPages.subarray(offset, offset + 4)
      return { index, width, height, usedWidth, usedHeight }
    })
    const placementCount = engine.atlas_placements_len()
    const packedPlacements = new Uint32Array(memory, engine.atlas_placements_ptr(), placementCount * 4)
    const placements = Array.from({ length: placementCount }, (_, index) => {
      const offset = index * 4
      const [item, page, x, y] = packedPlacements.subarray(offset, offset + 4)
      return { ...queue[item], page, x, y }
    })
    const failed = Array.from(new Uint32Array(memory, engine.atlas_failed_ptr(), engine.atlas_failed_len()),
      (index) => queue[index].id)
    return { pages, placements, failed }
  })

  // Standalone `solveFk(...)` callers (tests / fallback probes) still work through
  // the stateless entry point; Skeleton instances use the zero-copy workspace below.
  setFkSolver((bones, position, rotation, scale, shear, world, worldRotation, worldScale, start = 0) => {
    const count = bones.length
    const first = Math.max(0, start)
    if (first >= count) return
    engine.reserve_pose(count)
    syncMemoryViews()
    const memory = engine.memory.buffer
    const hierarchy = new Int32Array(memory, engine.bones_ptr(), count * 3)
    const input = new Float32Array(memory, engine.local_ptr(), count * 7)
    const output = new Float32Array(memory, engine.world_ptr(), count * 19)

    // Partial solves can follow a constraint that directly changed a parent
    // matrix. Use the caller's latest matrices for the prefix.
    for (let index = 0; index < first; index++) {
      output.set(world.subarray(index * 16, index * 16 + 16), index * 19)
    }
    for (let index = first; index < count; index++) {
      const bone = bones[index]
      const topology = index * 3
      hierarchy[topology] = bone.parentIndex
      hierarchy[topology + 1] = Number(bone.inheritRotation)
      hierarchy[topology + 2] = Number(bone.inheritScale)
      const pair = index * 2
      const local = index * 7
      input[local] = position[pair]
      input[local + 1] = position[pair + 1]
      input[local + 2] = rotation[index]
      input[local + 3] = scale[pair]
      input[local + 4] = scale[pair + 1]
      input[local + 5] = shear[pair]
      input[local + 6] = shear[pair + 1]
    }
    engine.update_pose(first)
    syncMemoryViews()
    for (let index = first; index < count; index++) {
      const offset = index * 19
      world.set(output.subarray(offset, offset + 16), index * 16)
      worldRotation[index] = output[offset + 16]
      worldScale[index * 2] = output[offset + 17]
      worldScale[index * 2 + 1] = output[offset + 18]
    }
  })

  setPoseWorkspaceFactory((bones, boneCount) => {
    if (typeof engine.pose_create !== 'function') return null
    const workspace = new WasmPoseWorkspace(engine, bones, boneCount)
    syncMemoryViews()
    poseWorkspaces.add(workspace)
    return workspace
  })

  if (typeof engine.mesh_scene_create === 'function') {
    setMeshSceneFactory((asset, maps) => {
      try {
        const scene = new WasmMeshScene(engine, asset, maps)
        syncMemoryViews()
        meshScenes.add(scene)
        return scene
      } catch (error) {
        console.warn('WASM mesh scene unavailable, falling back to JS', error)
        return null
      }
    })
  } else {
    setMeshSceneFactory(null)
  }

  if (typeof engine.auto_weights_run === 'function') {
    setAutoWeightKernel((request) => {
      try {
        return runAutoWeightsKernel(engine, request)
      } catch (error) {
        console.warn('WASM auto weights unavailable, falling back to JS', error)
        return null
      }
    })
  } else {
    setAutoWeightKernel(null)
  }

  if (typeof engine.auto_mesh_run === 'function') {
    setAutoMeshKernel((input) => {
      try {
        return runAutoMeshKernel(engine, input)
      } catch (error) {
        console.warn('WASM auto mesh unavailable, falling back to JS', error)
        return { status: 'error' }
      }
    })
  } else {
    setAutoMeshKernel(null)
  }

  if (typeof engine.weight_pack_run === 'function') {
    setWeightPackKernel((request) => {
      try {
        return runWeightPackKernel(engine, request)
      } catch (error) {
        console.warn('WASM weight pack unavailable, falling back to JS', error)
        return null
      }
    })
  } else {
    setWeightPackKernel(null)
  }
}

/** 测试用：解除 WASM hooks，恢复 JS reference 实现。 */
export function resetWasmEngine(): void {
  for (const workspace of [...poseWorkspaces]) workspace.destroy()
  poseWorkspaces.clear()
  for (const scene of [...meshScenes]) scene.dispose()
  meshScenes.clear()
  activeEngine = null
  activeBuffer = null
  setFkSolver(solveFkInJavaScript)
  setBezierEvaluator(undefined)
  setAtlasPacker(packMaxRectsInJavaScript)
  setPoseWorkspaceFactory(null)
  setMeshSceneFactory(null)
  setAutoWeightKernel(null)
  setAutoMeshKernel(null)
  setWeightPackKernel(null)
}

export async function loadWasmEngine(): Promise<void> {
  const response = await fetch(engineUrl)
  if (!response.ok) throw new Error(`加载骨骼引擎失败 (${response.status})`)
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer())
  bindWasmEngine(instance)
}
