import * as Three from 'three'
import type { VatMetadata } from '@core/codec/vatBaker'
import { BlendMode } from '@core/model/types'
import { RUNTIME_PPU } from '@core/codec/runtimeSkeJson'
import { VatInstanceController, parseVatMetadata } from './vatInstanceCore'
import type { VatInstanceControllerOptions, VatInstanceEvent } from './vatInstanceCore'
import { loadThreeTextures } from './threejsView'
import type { PageInput } from './threejsView'

export type VatTextureInput = Three.Texture | Uint8Array | Blob | string | HTMLImageElement | ImageBitmap

export interface ThreeVatInput extends VatInstanceControllerOptions {
  /** `*.vat.json` 文本或已解析的对象 */
  vatJson: string | VatMetadata
  /** `*_vat_pos.png` 位置烘焙贴图（支持 Uint8Array / Blob / URL / Image / THREE.Texture） */
  positionTexture: VatTextureInput
  /** 可选 `*_vat_color.png` 颜色烘焙贴图 */
  colorTexture?: VatTextureInput | null
  /** 角色图集页（支持 PageInput[] 或与 metadata.textures 对齐的 THREE.Texture[]） */
  pages?: PageInput[]
  textures?: Three.Texture[]
  /** 挂到已有的 three 场景；不传时可将 `view.group` 自行 add 到任意 Object3D */
  parent?: Three.Object3D
  /** 1 世界单位 = ppu 像素；缺省取 vat.json 里的 ppu（设为 1 可保持原始世界单位） */
  ppu?: number
}

const VAT_VERTEX_SHADER = /* glsl */ `
attribute float aVertexId;
attribute vec4 aInstanceAnim;
attribute vec4 aInstanceColor;

uniform sampler2D uVatPosTex;
uniform sampler2D uVatColorTex;
uniform vec2 uVatTexSize;
uniform vec2 uBoundsMin;
uniform vec2 uBoundsMax;
uniform float uHasColorTex;

varying vec2 vUv;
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
  float startFrame = aInstanceAnim.x;
  float maxFrame = max(0.0, aInstanceAnim.y - 1.0);
  float localFrame = clamp(aInstanceAnim.z, 0.0, maxFrame);
  float visible = aInstanceAnim.w;

  float f0 = floor(localFrame);
  float f1 = min(f0 + 1.0, maxFrame);
  float frac = localFrame - f0;

  vec2 p0 = sampleVatPos(aVertexId, startFrame + f0);
  vec2 p1 = sampleVatPos(aVertexId, startFrame + f1);
  vec2 localPos = mix(p0, p1, frac) * visible;

  vec4 vatCol = vec4(1.0);
  if (uHasColorTex > 0.5) {
    vec4 c0 = sampleVatColor(aVertexId, startFrame + f0);
    vec4 c1 = sampleVatColor(aVertexId, startFrame + f1);
    vatCol = mix(c0, c1, frac);
  }

  vUv = uv;
  vColor = vatCol * aInstanceColor * vec4(1.0, 1.0, 1.0, visible);

  vec4 mvPosition = vec4(localPos, 0.0, 1.0);
  #ifdef USE_INSTANCING
    mvPosition = instanceMatrix * mvPosition;
  #endif
  gl_Position = projectionMatrix * modelViewMatrix * mvPosition;
}
`

const VAT_FRAGMENT_SHADER = /* glsl */ `
uniform sampler2D uMainTex;
varying vec2 vUv;
varying vec4 vColor;

void main() {
  vec4 tex = texture2D(uMainTex, vUv);
  vec4 col = tex * vColor;
  if (col.a <= 0.001) discard;
  gl_FragColor = col;
  #include <colorspace_fragment>
}
`

function createWhiteTexture(): Three.DataTexture {
  const tex = new Three.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, Three.RGBAFormat)
  tex.minFilter = Three.NearestFilter
  tex.magFilter = Three.NearestFilter
  tex.generateMipmaps = false
  tex.flipY = false
  tex.colorSpace = Three.NoColorSpace
  tex.needsUpdate = true
  return tex
}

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
      // 某些环境不支持 options，回退到 Image
    }
  }

  const url = URL.createObjectURL(blob)
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('[hao2d] 无法解码 VAT 贴图'))
      img.src = url
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function resolveVatDataTexture(input: VatTextureInput): Promise<{ texture: Three.Texture; owned: boolean }> {
  if (input instanceof Three.Texture) {
    input.minFilter = Three.NearestFilter
    input.magFilter = Three.NearestFilter
    input.generateMipmaps = false
    input.flipY = false
    input.premultiplyAlpha = false
    input.colorSpace = Three.NoColorSpace
    input.wrapS = Three.ClampToEdgeWrapping
    input.wrapT = Three.ClampToEdgeWrapping
    input.needsUpdate = true
    return { texture: input, owned: false }
  }
  const source =
    input instanceof Uint8Array || input instanceof Blob || typeof input === 'string'
      ? await decodeRawImage(input)
      : input
  const texture = new Three.Texture(source)
  texture.minFilter = Three.NearestFilter
  texture.magFilter = Three.NearestFilter
  texture.generateMipmaps = false
  texture.flipY = false
  texture.premultiplyAlpha = false
  texture.colorSpace = Three.NoColorSpace
  texture.wrapS = Three.ClampToEdgeWrapping
  texture.wrapT = Three.ClampToEdgeWrapping
  texture.needsUpdate = true
  return { texture, owned: true }
}

function applyBlendMode(material: Three.ShaderMaterial, blendMode: number): void {
  if (blendMode === BlendMode.Additive) {
    material.blending = Three.AdditiveBlending
  } else if (blendMode === BlendMode.Multiply) {
    material.blending = Three.MultiplyBlending
  } else if (blendMode === BlendMode.Screen) {
    material.blending = Three.CustomBlending
    material.blendEquation = Three.AddEquation
    material.blendSrc = Three.OneFactor
    material.blendDst = Three.OneMinusSrcColorFactor
  } else {
    material.blending = Three.NormalBlending
  }
}

/**
 * Three.js 版 GPU Instancing 烘焙动画视图（VAT）。
 *
 * 每个 submesh 对应一个 `THREE.InstancedMesh`，所有实例共享同一份 `instanceMatrix`、
 * `aInstanceAnim` 与 `aInstanceColor` 缓冲：单次 DrawCall 即可同时渲染数百上千个不同动作、
 * 不同时间进度、不同位置与染色的角色。
 */
export class ThreeVatInstancedView {
  readonly group = new Three.Group()
  readonly meshes: Three.InstancedMesh[] = []
  readonly metadata: VatMetadata
  readonly controller: VatInstanceController

  private readonly animAttr: Three.InstancedBufferAttribute
  private readonly colorAttr: Three.InstancedBufferAttribute
  private readonly dummyMatrix = new Three.Matrix4()
  private readonly dummyPos = new Three.Vector3()
  private readonly dummyQuat = new Three.Quaternion()
  private readonly dummyScale = new Three.Vector3(1, 1, 1)
  private readonly dummyEuler = new Three.Euler()
  private readonly disposables: Array<() => void> = []

  constructor(
    metadata: VatMetadata,
    controller: VatInstanceController,
    posTex: Three.Texture,
    colorTex: Three.Texture | null,
    atlasTextures: Three.Texture[],
    ppu: number,
    ownedCleanups: Array<() => void>
  ) {
    this.metadata = metadata
    this.controller = controller
    this.disposables.push(...ownedCleanups)

    const fallbackWhite = createWhiteTexture()
    this.disposables.push(() => fallbackWhite.dispose())

    this.animAttr = new Three.InstancedBufferAttribute(controller.animBuffer, 4)
    this.colorAttr = new Three.InstancedBufferAttribute(controller.colorBuffer, 4)

    const vertexCount = metadata.mesh.vertexCount
    const positions3 = new Float32Array(vertexCount * 3)
    const vertexIds = new Float32Array(vertexCount)
    const uvs = new Float32Array(metadata.mesh.uvs.length)
    for (let i = 0; i < vertexCount; i++) {
      positions3[i * 3] = metadata.mesh.basePositions[i * 2] ?? 0
      positions3[i * 3 + 1] = metadata.mesh.basePositions[i * 2 + 1] ?? 0
      positions3[i * 3 + 2] = 0
      vertexIds[i] = i
      uvs[i * 2] = metadata.mesh.uvs[i * 2] ?? 0
      // loadThreeTextures 已经将图集纹理设为 flipY = false，这里直接沿用导出 UV 口径
      uvs[i * 2 + 1] = metadata.mesh.uvs[i * 2 + 1] ?? 0
    }

    const posAttr = new Three.BufferAttribute(positions3, 3)
    const uvAttr = new Three.BufferAttribute(uvs, 2)
    const idAttr = new Three.BufferAttribute(vertexIds, 1)

    for (let s = 0; s < metadata.mesh.submeshes.length; s++) {
      const sub = metadata.mesh.submeshes[s]
      const geometry = new Three.BufferGeometry()
      geometry.setAttribute('position', posAttr)
      geometry.setAttribute('uv', uvAttr)
      geometry.setAttribute('aVertexId', idAttr)
      geometry.setAttribute('aInstanceAnim', this.animAttr)
      geometry.setAttribute('aInstanceColor', this.colorAttr)
      geometry.setIndex(sub.indices)

      const mainTex = atlasTextures[sub.materialIndex] ?? fallbackWhite
      const material = new Three.ShaderMaterial({
        vertexShader: VAT_VERTEX_SHADER,
        fragmentShader: VAT_FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        side: Three.DoubleSide,
        uniforms: {
          uMainTex: { value: mainTex },
          uVatPosTex: { value: posTex },
          uVatColorTex: { value: colorTex ?? fallbackWhite },
          uVatTexSize: { value: new Three.Vector2(metadata.vertexCount, metadata.totalFrames) },
          uBoundsMin: { value: new Three.Vector2(metadata.bounds.minX, metadata.bounds.minY) },
          uBoundsMax: { value: new Three.Vector2(metadata.bounds.maxX, metadata.bounds.maxY) },
          uHasColorTex: { value: colorTex ? 1 : 0 }
        }
      })
      applyBlendMode(material, sub.blendMode)

      const instMesh = new Three.InstancedMesh(geometry, material, controller.maxInstances)
      instMesh.count = controller.count
      instMesh.frustumCulled = false
      instMesh.renderOrder = s
      this.meshes.push(instMesh)
      this.group.add(instMesh)

      this.disposables.push(() => {
        geometry.dispose()
        material.dispose()
        instMesh.dispose()
      })
    }

    this.group.scale.set(ppu, ppu, 1)
    this.syncAllTransforms()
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

  setCount(next: number): void {
    this.controller.setCount(next)
    for (const mesh of this.meshes) mesh.count = this.controller.count
  }

  setTransform(
    index: number,
    x: number,
    y: number,
    rotation = 0,
    scaleX = 1,
    scaleY = scaleX,
    z = 0
  ): void {
    this.controller.setTransform(index, x, y, rotation, scaleX, scaleY, z)
    this.writeMatrix(index)
  }

  play(index: number, clipName?: string, loop = true, startTime = 0): boolean {
    const ok = this.controller.play(index, clipName, loop, startTime)
    if (ok) this.animAttr.needsUpdate = true
    return ok
  }

  setTime(index: number, seconds: number): void {
    this.controller.setTime(index, seconds)
    this.animAttr.needsUpdate = true
  }

  setSpeed(index: number, speed: number): void {
    this.controller.setSpeed(index, speed)
  }

  setPaused(index: number, paused: boolean): void {
    this.controller.setPaused(index, paused)
  }

  setVisible(index: number, visible: boolean): void {
    this.controller.setVisible(index, visible)
    this.animAttr.needsUpdate = true
  }

  setTint(index: number, r: number, g: number, b: number, a = 1): void {
    this.controller.setTint(index, r, g, b, a)
    this.colorAttr.needsUpdate = true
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

  update(dt: number): void {
    this.controller.update(dt)
    if (this.controller.animDirty) {
      this.animAttr.needsUpdate = true
      this.controller.animDirty = false
    }
    if (this.controller.colorDirty) {
      this.colorAttr.needsUpdate = true
      this.controller.colorDirty = false
    }
    if (this.controller.transformDirty) {
      this.syncAllTransforms()
      this.controller.transformDirty = false
    }
  }

  destroy(): void {
    this.group.removeFromParent()
    for (const dispose of this.disposables) dispose()
    this.disposables.length = 0
    this.meshes.length = 0
  }

  private writeMatrix(index: number): void {
    this.dummyPos.set(
      this.controller.posX[index],
      this.controller.posY[index],
      this.controller.posZ[index]
    )
    this.dummyEuler.set(0, 0, this.controller.rotRad[index])
    this.dummyQuat.setFromEuler(this.dummyEuler)
    this.dummyScale.set(this.controller.scaleX[index], this.controller.scaleY[index], 1)
    this.dummyMatrix.compose(this.dummyPos, this.dummyQuat, this.dummyScale)
    for (const mesh of this.meshes) {
      mesh.setMatrixAt(index, this.dummyMatrix)
      mesh.instanceMatrix.needsUpdate = true
    }
  }

  private syncAllTransforms(): void {
    for (let i = 0; i < this.controller.maxInstances; i++) {
      this.writeMatrix(i)
    }
  }
}

/**
 * 创建 Three.js GPU Instancing 烘焙动画视图（供 `Hao2dThreeRuntime.createVatInstanced` 调用）。
 */
export async function createThreeVatInstanced(input: ThreeVatInput): Promise<ThreeVatInstancedView> {
  const metadata = parseVatMetadata(input.vatJson)
  const controller = new VatInstanceController(metadata, input)
  const ownedCleanups: Array<() => void> = []

  const pos = await resolveVatDataTexture(input.positionTexture)
  if (pos.owned) ownedCleanups.push(() => pos.texture.dispose())

  let colorTex: Three.Texture | null = null
  if (input.colorTexture) {
    const col = await resolveVatDataTexture(input.colorTexture)
    colorTex = col.texture
    if (col.owned) ownedCleanups.push(() => col.texture.dispose())
  }

  let atlasTextures: Three.Texture[] = []
  if (input.textures && input.textures.length > 0) {
    atlasTextures = input.textures
  } else if (input.pages && input.pages.length > 0) {
    const store = await loadThreeTextures(input.pages)
    ownedCleanups.push(() => store.dispose())
    atlasTextures = metadata.textures.map((name) => store.get(name))
  }

  const ppu = input.ppu ?? metadata.ppu ?? RUNTIME_PPU
  const view = new ThreeVatInstancedView(
    metadata,
    controller,
    pos.texture,
    colorTex,
    atlasTextures,
    ppu,
    ownedCleanups
  )
  if (input.parent) input.parent.add(view.group)
  return view
}
