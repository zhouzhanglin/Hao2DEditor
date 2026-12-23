import type { VatClipInfo, VatEvent, VatMetadata } from '@core/codec/vatBaker'

export interface VatInstanceEvent extends VatEvent {
  instanceIndex: number
  clipName: string
}

export interface VatInstanceControllerOptions {
  /** 最大实例数（预先分配 GPU 缓冲大小，默认 256） */
  maxInstances?: number
  /** 初始激活实例数（默认 1） */
  count?: number
  /** 初始播放的动画名；缺省取第一个 clip */
  defaultClip?: string
  /** 初始是否循环播放（默认 true） */
  loop?: boolean
  /** 动画事件回调（每次 update 跨过事件帧时触发） */
  onEvent?: ((event: VatInstanceEvent) => void) | null
}

/**
 * 解析 `*.vat.json` 文本或对象，并做基础字段校验。
 */
export function parseVatMetadata(input: string | VatMetadata): VatMetadata {
  const data = typeof input === 'string' ? (JSON.parse(input) as VatMetadata) : input
  if (!data || data.format !== 'hao2d-vat') {
    throw new Error('[hao2d] 无效的 VAT 元数据：缺少 format = "hao2d-vat"')
  }
  return data
}

/**
 * 与渲染后端无关的 GPU Instancing（VAT）实例状态控制器。
 *
 * `hao2d-three.js` 与 `hao2d-pixi.js` 共用这一份核心逻辑：
 * - 维护每个实例的 2D 变换（x, y, z, rotation, scaleX, scaleY）、动画剪辑、播放时间、速度、显隐与染色；
 * - 打包成紧凑的 Float32Array 供 GPU 实例化属性上传：
 *   - `animBuffer`（每实例 4 float）：`(startFrame, frameCount, localFrame, visible)`
 *   - `colorBuffer`（每实例 4 float）：`(r, g, b, a)`
 *   - `transform2dA`（每实例 4 float）：2D 仿射矩阵 `(a, b, c, d)`
 *   - `transform2dT`（每实例 2 float）：2D 平移 `(tx, ty)`
 * - 零 GC 热路径：`update(dt)` 直接原地写 typed array。
 */
export class VatInstanceController {
  readonly metadata: VatMetadata
  readonly maxInstances: number
  readonly clipNames: string[]

  /** 每实例 4 float: [startFrame, frameCount, localFrame, visible(0|1)] */
  readonly animBuffer: Float32Array
  /** 每实例 4 float: [r, g, b, a] */
  readonly colorBuffer: Float32Array
  /** 每实例 4 float: 2D 仿射矩阵 [a, b, c, d]（PixiJS 2D GPU Instancing 用） */
  readonly transform2dA: Float32Array
  /** 每实例 2 float: 2D 平移 [tx, ty]（PixiJS 2D GPU Instancing 用） */
  readonly transform2dT: Float32Array

  /** 每实例原始变换参数（Three.js 组合 4x4 矩阵或查询用） */
  readonly posX: Float32Array
  readonly posY: Float32Array
  readonly posZ: Float32Array
  readonly rotRad: Float32Array
  readonly scaleX: Float32Array
  readonly scaleY: Float32Array

  private readonly clipIndexByName = new Map<string, number>()
  private readonly instClip: Int32Array
  private readonly instTime: Float32Array
  private readonly instSpeed: Float32Array
  private readonly instLoop: Uint8Array
  private readonly instPaused: Uint8Array
  private readonly instVisible: Uint8Array
  private readonly instStartEvents: Uint8Array
  private readonly pendingEvents: VatInstanceEvent[] = []

  onEvent: ((event: VatInstanceEvent) => void) | null = null

  private activeCount: number
  animDirty = true
  colorDirty = true
  transformDirty = true

  constructor(metadata: VatMetadata, options: VatInstanceControllerOptions = {}) {
    this.metadata = metadata
    this.maxInstances = Math.max(1, Math.floor(options.maxInstances ?? 256))
    this.activeCount = Math.max(0, Math.min(this.maxInstances, Math.floor(options.count ?? 1)))
    this.onEvent = options.onEvent ?? null
    this.clipNames = metadata.clips.map((clip) => clip.name)
    metadata.clips.forEach((clip, index) => this.clipIndexByName.set(clip.name, index))

    const n = this.maxInstances
    this.animBuffer = new Float32Array(n * 4)
    this.colorBuffer = new Float32Array(n * 4)
    this.transform2dA = new Float32Array(n * 4)
    this.transform2dT = new Float32Array(n * 2)

    this.posX = new Float32Array(n)
    this.posY = new Float32Array(n)
    this.posZ = new Float32Array(n)
    this.rotRad = new Float32Array(n)
    this.scaleX = new Float32Array(n).fill(1)
    this.scaleY = new Float32Array(n).fill(1)

    this.instClip = new Int32Array(n)
    this.instTime = new Float32Array(n)
    this.instSpeed = new Float32Array(n).fill(1)
    this.instLoop = new Uint8Array(n).fill(options.loop === false ? 0 : 1)
    this.instPaused = new Uint8Array(n)
    this.instVisible = new Uint8Array(n).fill(1)
    this.instStartEvents = new Uint8Array(n).fill(1)

    const defaultClipIdx =
      options.defaultClip && this.clipIndexByName.has(options.defaultClip)
        ? (this.clipIndexByName.get(options.defaultClip) ?? 0)
        : 0

    for (let i = 0; i < n; i++) {
      this.instClip[i] = defaultClipIdx
      this.colorBuffer[i * 4] = 1
      this.colorBuffer[i * 4 + 1] = 1
      this.colorBuffer[i * 4 + 2] = 1
      this.colorBuffer[i * 4 + 3] = 1
      this.transform2dA[i * 4] = 1
      this.transform2dA[i * 4 + 3] = 1
      this.syncAnimSlot(i)
    }
  }

  get count(): number {
    return this.activeCount
  }

  setCount(next: number): void {
    this.activeCount = Math.max(0, Math.min(this.maxInstances, Math.floor(next)))
  }

  /**
   * 设置单个实例的 2D/3D 变换（rotation 为弧度，scale 默认 1）。
   */
  setTransform(
    index: number,
    x: number,
    y: number,
    rotation = 0,
    scaleX = 1,
    scaleY = scaleX,
    z = 0
  ): void {
    if (index < 0 || index >= this.maxInstances) return
    this.posX[index] = x
    this.posY[index] = y
    this.posZ[index] = z
    this.rotRad[index] = rotation
    this.scaleX[index] = scaleX
    this.scaleY[index] = scaleY

    const cos = Math.cos(rotation)
    const sin = Math.sin(rotation)
    const o4 = index * 4
    this.transform2dA[o4] = cos * scaleX
    this.transform2dA[o4 + 1] = sin * scaleX
    this.transform2dA[o4 + 2] = -sin * scaleY
    this.transform2dA[o4 + 3] = cos * scaleY
    const o2 = index * 2
    this.transform2dT[o2] = x
    this.transform2dT[o2 + 1] = y
    this.transformDirty = true
  }

  /** 切换实例正在播放的动画剪辑；clipName 缺省时重播当前剪辑 */
  play(index: number, clipName?: string, loop = true, startTime = 0): boolean {
    if (index < 0 || index >= this.maxInstances) return false
    if (clipName !== undefined) {
      const found = this.clipIndexByName.get(clipName)
      if (found === undefined) return false
      this.instClip[index] = found
    }
    this.instLoop[index] = loop ? 1 : 0
    this.instPaused[index] = 0
    this.instTime[index] = Math.max(0, startTime)
    this.instStartEvents[index] = startTime <= 0 ? 1 : 0
    this.syncAnimSlot(index)
    this.animDirty = true
    return true
  }

  setTime(index: number, seconds: number): void {
    if (index < 0 || index >= this.maxInstances) return
    this.instTime[index] = Math.max(0, seconds)
    this.instStartEvents[index] = 0
    this.syncAnimSlot(index)
    this.animDirty = true
  }

  /** 取出并清空上次调用以来触发的所有实例动画事件 */
  takeEvents(): VatInstanceEvent[] {
    if (this.pendingEvents.length === 0) return []
    return this.pendingEvents.splice(0, this.pendingEvents.length)
  }

  setSpeed(index: number, speed: number): void {
    if (index < 0 || index >= this.maxInstances) return
    this.instSpeed[index] = Number.isFinite(speed) ? speed : 1
  }

  setPaused(index: number, paused: boolean): void {
    if (index < 0 || index >= this.maxInstances) return
    this.instPaused[index] = paused ? 1 : 0
  }

  setVisible(index: number, visible: boolean): void {
    if (index < 0 || index >= this.maxInstances) return
    this.instVisible[index] = visible ? 1 : 0
    this.animBuffer[index * 4 + 3] = visible ? 1 : 0
    this.animDirty = true
  }

  setTint(index: number, r: number, g: number, b: number, a = 1): void {
    if (index < 0 || index >= this.maxInstances) return
    const o = index * 4
    this.colorBuffer[o] = r
    this.colorBuffer[o + 1] = g
    this.colorBuffer[o + 2] = b
    this.colorBuffer[o + 3] = a
    this.colorDirty = true
  }

  /** 推进所有激活实例的动画时间并更新 GPU 参数缓冲 */
  update(dt: number): void {
    if (!Number.isFinite(dt) || dt === 0 || this.activeCount === 0) return
    const clips = this.metadata.clips
    if (clips.length === 0) return

    for (let i = 0; i < this.activeCount; i++) {
      if (this.instPaused[i]) continue
      const clip = clips[this.instClip[i]]
      if (!clip) continue

      const step = dt * this.instSpeed[i]
      const prev = this.instTime[i]
      const raw = prev + step
      const events = clip.events

      if (events && events.length > 0 && step > 0) {
        const startFlag = this.instStartEvents[i] !== 0
        this.instStartEvents[i] = 0
        const lo = startFlag ? -1e-9 : prev
        const dur = clip.duration
        if (this.instLoop[i] && dur > 0 && raw >= dur) {
          this.emitRange(i, clip, events, lo, dur)
          const cycles = Math.min(10000, Math.floor(raw / dur))
          for (let c = 1; c < cycles; c++) {
            this.emitRange(i, clip, events, -1e-9, dur)
          }
          this.emitRange(i, clip, events, -1e-9, raw % dur)
        } else {
          this.emitRange(i, clip, events, lo, Math.min(raw, dur))
        }
      } else if (step > 0) {
        this.instStartEvents[i] = 0
      }

      if (clip.frameCount <= 1 || clip.duration <= 0) continue

      let next = raw
      if (this.instLoop[i]) {
        next = ((next % clip.duration) + clip.duration) % clip.duration
      } else {
        next = Math.max(0, Math.min(clip.duration, next))
      }
      this.instTime[i] = next
      this.syncAnimSlot(i, clip)
    }
    this.animDirty = true
  }

  private emitRange(
    instanceIndex: number,
    clip: VatClipInfo,
    events: readonly VatEvent[],
    lo: number,
    hi: number
  ): void {
    for (let k = 0; k < events.length; k++) {
      const ev = events[k]
      if (ev.time > lo && ev.time <= hi) {
        const item: VatInstanceEvent = {
          instanceIndex,
          clipName: clip.name,
          time: ev.time,
          name: ev.name,
          stringParam: ev.stringParam ?? '',
          intParam: ev.intParam ?? 0,
          floatParam: ev.floatParam ?? 0
        }
        this.pendingEvents.push(item)
        this.onEvent?.(item)
      }
    }
  }

  private syncAnimSlot(index: number, clipOverride?: VatClipInfo): void {
    const clip = clipOverride ?? this.metadata.clips[this.instClip[index]]
    const o = index * 4
    if (!clip) {
      this.animBuffer[o] = 0
      this.animBuffer[o + 1] = 1
      this.animBuffer[o + 2] = 0
      this.animBuffer[o + 3] = 0
      return
    }
    const maxFrame = Math.max(0, clip.frameCount - 1)
    let localFrame = 0
    if (maxFrame > 0 && clip.duration > 0) {
      const t = this.instLoop[index]
        ? ((this.instTime[index] % clip.duration) + clip.duration) % clip.duration
        : Math.max(0, Math.min(clip.duration, this.instTime[index]))
      localFrame = (t / clip.duration) * maxFrame
    }
    this.animBuffer[o] = clip.startFrame
    this.animBuffer[o + 1] = clip.frameCount
    this.animBuffer[o + 2] = localFrame
    this.animBuffer[o + 3] = this.instVisible[index]
  }
}
