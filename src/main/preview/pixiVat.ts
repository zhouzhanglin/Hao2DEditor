import { Buffer, BufferUsage, Container, Geometry, ImageSource, Mesh, Shader, State, Texture } from 'pixi.js'
import type { BLEND_MODES } from 'pixi.js'
import type { VatMetadata } from '@core/codec/vatBaker'
import { BlendMode } from '@core/model/types'
import { RUNTIME_PPU } from '@core/codec/runtimeSkeJson'
import { VatInstanceController, parseVatMetadata } from './vatInstanceCore'
import type { VatInstanceControllerOptions, VatInstanceEvent } from './vatInstanceCore'

export type PixiVatTextureInput = Texture | Uint8Array | Blob | string | HTMLImageElement | ImageBitmap

export interface PixiVatPageInput {
  name: string
  bytes: Uint8Array
}

export interface PixiVatInput extends VatInstanceControllerOptions {
  /** `*.vat.json` 文本或已解析的对象 */
  vatJson: string | VatMetadata
  /** `*_vat_pos.png` 位置烘焙贴图 */
  positionTexture: PixiVatTextureInput
  /** 可选 `*_vat_color.png` 颜色烘焙贴图 */
  colorTexture?: PixiVatTextureInput | null
  /** 角色图集页（支持 PixiVatPageInput[] 或与 metadata.textures 对齐的 PIXI.Texture[]） */
  pages?: PixiVatPageInput[]
  textures?: Texture[]
  /** 可选父容器：传入时自动 addChild(view.container) */
  parent?: Container
  /** 1 世界单位 = ppu 像素；缺省取 vat.json 里的 ppu */
  ppu?: number
}

const PIXI_VAT_VERTEX = /* glsl */ `
precision highp float;

attribute vec2 aUV;
attribute float aVertexId;
attribute vec4 aInstTransform0;
attribute vec2 aInstTransform1;
attribute vec4 aInstAnim;
attribute vec4 aInstColor;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;

uniform sampler2D uVatPosTex;
uniform sampler2D uVatColorTex;
uniform vec2 uVatTexSize;
uniform vec2 uBoundsMin;
uniform vec2 uBoundsMax;
uniform float uHasColorTex;

varying vec2 vUV;
varying vec4 vColor;

vec2 sampleVatPos(float vid, float row) {
  vec2 uv = vec2((vid + 0.5) / uVatTexSize.x, (row + 0.5) / uVatTexSize.y);
  vec4 enc = texture2D(uVatPosTex, uv);
  float nx = (enc.r * 65280.0 + enc.g * 255.0) / 65535.0;
  float ny = (enc.b * 65280.0 + enc.a * 255.0) / 65535.0;
  return mix(uBoundsMin, uBoundsMax, vec2(nx, ny));
}

vec4 sampleVatColor(float vid, float row) {
  vec2 uv = vec2((vid + 0.5) / uVatTexSize.x, (row + 0.5) / uVatTexSize.y);
  return texture2D(uVatColorTex, uv);
}

void main() {
  float startFrame = aInstAnim.x;
  float maxFrame = max(0.0, aInstAnim.y - 1.0);
  float localFrame = clamp(aInstAnim.z, 0.0, maxFrame);
  float visible = aInstAnim.w;

  float f0 = floor(localFrame);
  float f1 = min(f0 + 1.0, maxFrame);
  float frac = localFrame - f0;

  vec2 p0 = sampleVatPos(aVertexId, startFrame + f0);
  vec2 p1 = sampleVatPos(aVertexId, startFrame + f1);
  vec2 localPos = mix(p0, p1, frac) * visible;

  // 应用每实例 2D 仿射变换：aInstTransform0 = (a, b, c, d), aInstTransform1 = (tx, ty)
  vec2 instPos = vec2(
    aInstTransform0.x * localPos.x + aInstTransform0.z * localPos.y + aInstTransform1.x,
    aInstTransform0.y * localPos.x + aInstTransform0.w * localPos.y + aInstTransform1.y
  );

  vec4 vatCol = vec4(1.0);
  if (uHasColorTex > 0.5) {
    vec4 c0 = sampleVatColor(aVertexId, startFrame + f0);
    vec4 c1 = sampleVatColor(aVertexId, startFrame + f1);
    vatCol = mix(c0, c1, frac);
  }

  vUV = aUV;
  vColor = vatCol * aInstColor * vec4(1.0, 1.0, 1.0, visible);

  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(instPos, 1.0)).xy, 0.0, 1.0);
}
`

const PIXI_VAT_FRAGMENT = /* glsl */ `
precision highp float;

uniform sampler2D uMainTex;
varying vec2 vUV;
varying vec4 vColor;

void main() {
  vec4 tex = texture2D(uMainTex, vUV);
  // PixiJS v8 图集纹理上传时默认预乘 alpha，State.for2d() 的混合模式也按预乘输出计算；
  // vColor.a < 1 时需把 RGB 再乘一次 vColor.a，避免半透明淡出时发亮。
  vec4 col = vec4(tex.rgb * vColor.rgb * vColor.a, tex.a * vColor.a);
  if (col.a <= 0.001) discard;
  gl_FragColor = col;
}
`

async function decodeRawImage(input: Uint8Array | Blob | string): Promise<ImageBitmap | HTMLImageElement> {
  let blob: Blob
  if (input instanceof Uint8Array) {
    const copy = new Uint8Array(input.byteLength)
    copy.set(input)
    blob = new Blob([copy], { type: 'image/png' })
  } else if (input instanceof Blob) {
    blob = input
  } else {
    const resp = await fetch(input)
    blob = await resp.blob()
  }

  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob, {
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none'
      })
    } catch {
      // 回退到 Image
    }
  }

  const url = URL.createObjectURL(blob)
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('[hao2d] 无法解码 Pixi VAT 贴图'))
      img.src = url
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function resolvePixiDataTexture(
  input: PixiVatTextureInput
): Promise<{ texture: Texture; owned: boolean }> {
  if (input instanceof Texture) {
    return { texture: input, owned: false }
  }
  const resource =
    input instanceof Uint8Array || input instanceof Blob || typeof input === 'string'
      ? await decodeRawImage(input)
      : input
  const source = new ImageSource({
    resource,
    scaleMode: 'nearest',
    addressMode: 'clamp-to-edge',
    autoGenerateMipmaps: false,
    alphaMode: 'no-premultiply-alpha'
  })
  return { texture: new Texture({ source }), owned: true }
}

async function resolvePixiAtlasTexture(bytes: Uint8Array): Promise<Texture> {
  const resource = await decodeRawImage(bytes)
  const source = new ImageSource({ resource, scaleMode: 'linear', addressMode: 'clamp-to-edge' })
  return new Texture({ source })
}

function pixiBlendMode(blendMode: number): BLEND_MODES {
  if (blendMode === BlendMode.Additive) return 'add'
  if (blendMode === BlendMode.Multiply) return 'multiply'
  if (blendMode === BlendMode.Screen) return 'screen'
  return 'normal'
}

/**
 * PixiJS v8 版 GPU Instancing 烘焙动画视图（VAT）。
 *
 * 每个 submesh 对应一个带实例化属性的 `PIXI.Mesh`（`Geometry.instanceCount`），
 * 所有实例共享 2D 变换 / 动画参数 / 染色 GPU 缓冲，单次 DrawCall 即可渲染大量不同动作与进度的角色。
 */
export class PixiVatInstancedView {
  readonly container = new Container()
  readonly meshes: Mesh<Geometry, Shader>[] = []
  readonly metadata: VatMetadata
  readonly controller: VatInstanceController

  private readonly transform0Buffer: Buffer
  private readonly transform1Buffer: Buffer
  private readonly animBuffer: Buffer
  private readonly colorBuffer: Buffer
  private readonly geometries: Geometry[] = []
  private readonly disposables: Array<() => void> = []

  constructor(
    metadata: VatMetadata,
    controller: VatInstanceController,
    posTex: Texture,
    colorTex: Texture | null,
    atlasTextures: Texture[],
    ppu: number,
    ownedCleanups: Array<() => void>
  ) {
    this.metadata = metadata
    this.controller = controller
    this.disposables.push(...ownedCleanups)

    const vertexCount = metadata.mesh.vertexCount
    const uvs = new Float32Array(metadata.mesh.uvs)
    const vertexIds = new Float32Array(vertexCount)
    for (let i = 0; i < vertexCount; i++) vertexIds[i] = i

    const uvBuffer = new Buffer({ data: uvs, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST })
    const idBuffer = new Buffer({ data: vertexIds, usage: BufferUsage.VERTEX | BufferUsage.COPY_DST })
    this.transform0Buffer = new Buffer({
      data: controller.transform2dA,
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST
    })
    this.transform1Buffer = new Buffer({
      data: controller.transform2dT,
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST
    })
    this.animBuffer = new Buffer({
      data: controller.animBuffer,
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST
    })
    this.colorBuffer = new Buffer({
      data: controller.colorBuffer,
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST
    })
    this.disposables.push(() => {
      uvBuffer.destroy()
      idBuffer.destroy()
      this.transform0Buffer.destroy()
      this.transform1Buffer.destroy()
      this.animBuffer.destroy()
      this.colorBuffer.destroy()
    })

    for (const sub of metadata.mesh.submeshes) {
      const indexData =
        vertexCount > 65535 ? new Uint32Array(sub.indices) : new Uint16Array(sub.indices)
      const geometry = new Geometry({
        attributes: {
          aUV: { buffer: uvBuffer, format: 'float32x2' },
          aVertexId: { buffer: idBuffer, format: 'float32' },
          aInstTransform0: { buffer: this.transform0Buffer, format: 'float32x4', instance: true },
          aInstTransform1: { buffer: this.transform1Buffer, format: 'float32x2', instance: true },
          aInstAnim: { buffer: this.animBuffer, format: 'float32x4', instance: true },
          aInstColor: { buffer: this.colorBuffer, format: 'float32x4', instance: true }
        },
        indexBuffer: indexData,
        instanceCount: controller.count
      })
      this.geometries.push(geometry)

      const mainTex = atlasTextures[sub.materialIndex] ?? Texture.WHITE
      const shader = Shader.from({
        gl: { vertex: PIXI_VAT_VERTEX, fragment: PIXI_VAT_FRAGMENT },
        resources: {
          uMainTex: mainTex.source,
          uVatPosTex: posTex.source,
          uVatColorTex: (colorTex ?? Texture.WHITE).source,
          vatUniforms: {
            uVatTexSize: {
              value: new Float32Array([metadata.vertexCount, metadata.totalFrames]),
              type: 'vec2<f32>'
            },
            uBoundsMin: {
              value: new Float32Array([metadata.bounds.minX, metadata.bounds.minY]),
              type: 'vec2<f32>'
            },
            uBoundsMax: {
              value: new Float32Array([metadata.bounds.maxX, metadata.bounds.maxY]),
              type: 'vec2<f32>'
            },
            uHasColorTex: { value: colorTex ? 1 : 0, type: 'f32' }
          }
        }
      })

      const state = State.for2d()
      state.culling = false
      state.blendMode = pixiBlendMode(sub.blendMode)

      const mesh = new Mesh<Geometry, Shader>({ geometry, shader, state })
      this.meshes.push(mesh)
      this.container.addChild(mesh)

      this.disposables.push(() => {
        mesh.destroy()
        geometry.destroy()
        shader.destroy()
      })
    }

    this.container.scale.set(ppu, ppu)
  }

  get count(): number {
    return this.controller.count
  }

  get maxInstances(): number {
    return this.controller.maxInstances
  }

  get clips(): string[] {
    return this.controller.clipNames
  }

  get onEvent(): ((event: VatInstanceEvent) => void) | null {
    return this.controller.onEvent
  }

  set onEvent(fn: ((event: VatInstanceEvent) => void) | null) {
    this.controller.onEvent = fn
  }

  takeEvents(): VatInstanceEvent[] {
    return this.controller.takeEvents()
  }

  setCount(next: number): void {
    this.controller.setCount(next)
    for (const geometry of this.geometries) {
      geometry.instanceCount = this.controller.count
    }
  }

  setTransform(
    index: number,
    x: number,
    y: number,
    rotation = 0,
    scaleX = 1,
    scaleY = scaleX
  ): void {
    this.controller.setTransform(index, x, y, rotation, scaleX, scaleY, 0)
  }

  play(index: number, clipName?: string, loop = true, startTime = 0): boolean {
    return this.controller.play(index, clipName, loop, startTime)
  }

  setTime(index: number, seconds: number): void {
    this.controller.setTime(index, seconds)
  }

  setSpeed(index: number, speed: number): void {
    this.controller.setSpeed(index, speed)
  }

  setPaused(index: number, paused: boolean): void {
    this.controller.setPaused(index, paused)
  }

  setVisible(index: number, visible: boolean): void {
    this.controller.setVisible(index, visible)
  }

  setTint(index: number, r: number, g: number, b: number, a = 1): void {
    this.controller.setTint(index, r, g, b, a)
  }

  update(dt: number): void {
    this.controller.update(dt)
    if (this.controller.animDirty) {
      this.animBuffer.update()
      this.controller.animDirty = false
    }
    if (this.controller.colorDirty) {
      this.colorBuffer.update()
      this.controller.colorDirty = false
    }
    if (this.controller.transformDirty) {
      this.transform0Buffer.update()
      this.transform1Buffer.update()
      this.controller.transformDirty = false
    }
  }

  destroy(): void {
    this.container.parent?.removeChild(this.container)
    for (const dispose of this.disposables) dispose()
    this.disposables.length = 0
    this.meshes.length = 0
    this.geometries.length = 0
    this.container.destroy()
  }
}

/**
 * 创建 PixiJS v8 GPU Instancing 烘焙动画视图（供 `Hao2dRuntime.createVatInstanced` 调用）。
 */
export async function createPixiVatInstanced(input: PixiVatInput): Promise<PixiVatInstancedView> {
  const metadata = parseVatMetadata(input.vatJson)
  const controller = new VatInstanceController(metadata, input)
  const ownedCleanups: Array<() => void> = []

  const pos = await resolvePixiDataTexture(input.positionTexture)
  if (pos.owned) ownedCleanups.push(() => pos.texture.destroy(true))

  let colorTex: Texture | null = null
  if (input.colorTexture) {
    const col = await resolvePixiDataTexture(input.colorTexture)
    colorTex = col.texture
    if (col.owned) ownedCleanups.push(() => col.texture.destroy(true))
  }

  let atlasTextures: Texture[] = []
  if (input.textures && input.textures.length > 0) {
    atlasTextures = input.textures
  } else if (input.pages && input.pages.length > 0) {
    const byName = new Map<string, Texture>()
    for (const page of input.pages) {
      const tex = await resolvePixiAtlasTexture(page.bytes)
      byName.set(page.name, tex)
      ownedCleanups.push(() => tex.destroy(true))
    }
    atlasTextures = metadata.textures.map((name) => byName.get(name) ?? Texture.WHITE)
  }

  const ppu = input.ppu ?? metadata.ppu ?? RUNTIME_PPU
  const view = new PixiVatInstancedView(
    metadata,
    controller,
    pos.texture,
    colorTex,
    atlasTextures,
    ppu,
    ownedCleanups
  )
  if (input.parent) input.parent.addChild(view.container)
  return view
}
