import { describe, expect, it } from 'vitest'

/**
 * 拖入/导入分派的回归测试（完全内存桩，不依赖磁盘）：
 * - 拖入文件夹时 JSON / atlas / 图片一起收集，能导入 Spine 动画而不是只登记图集页图片；
 * - 拖入 DragonBones 多个 JSON 时按内容识别骨骼 JSON，不依赖文件顺序（texture JSON 排在前面也能导）；
 * - 坏 JSON 不抛未处理异常，而是返回可读失败结果。
 */

const files = new Map<string, string>()

const fake = {
  readText: async (p: string) => ({ ok: true, data: files.get(p) ?? '' }),
  readBinary: async () => ({ ok: true, data: new Uint8Array([0]) }),
  listDir: async (dir: string) => {
    const prefix = dir.endsWith('/') ? dir : `${dir}/`
    const entries: Array<{
      path: string
      name: string
      relativePath: string
      isDirectory: boolean
      size: number
      mtimeMs: number
    }> = []
    const seenDirs = new Set<string>()
    for (const key of files.keys()) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      const [first, ...tail] = rest.split('/')
      if (tail.length > 0) {
        if (seenDirs.has(first)) continue
        seenDirs.add(first)
        entries.push({
          path: `${prefix}${first}`,
          name: first,
          relativePath: first,
          isDirectory: true,
          size: 0,
          mtimeMs: 0
        })
      } else {
        entries.push({
          path: key,
          name: first,
          relativePath: first,
          isDirectory: false,
          size: files.get(key)?.length ?? 0,
          mtimeMs: 0
        })
      }
    }
    return { ok: true, data: entries }
  },
  imageInfo: async (paths: string[]) => ({
    ok: true,
    data: paths.map((p) => ({ path: p, name: p.split('/').pop() ?? p, width: 128, height: 128 }))
  }),
  exists: async () => ({ ok: true, data: false }),
  deleteFile: async () => ({ ok: true, data: false }),
  registerAssetRoot: async () => ({ ok: true, data: undefined }),
  releaseImageCache: () => undefined,
  recentList: async () => ({ ok: true, data: [] }),
  recentAdd: async () => ({ ok: true, data: undefined }),
  recentRemove: async () => ({ ok: true, data: undefined }),
  writeText: async () => ({ ok: true, data: undefined }),
  writeBinary: async () => ({ ok: true, data: undefined }),
  writeBatch: async () => ({ ok: true, data: undefined }),
  copyFiles: async (list: unknown[]) => ({ ok: true, data: list }),
  fileUrl: () => '',
  imageUrl: async () => '',
  isDesktop: true,
  platform: 'darwin'
}

;(globalThis as unknown as { window: unknown }).window = { hao: fake }

const SPINE = JSON.stringify({
  skeleton: { spine: '4.1.0', fps: 30 },
  bones: [{ name: 'root' }],
  slots: [{ name: 'body', bone: 'root', attachment: 'body' }],
  skins: [{ name: 'default', attachments: { body: { body: { type: 'region', width: 10, height: 10 } } } }],
  animations: { idle: { bones: { root: { rotate: [{ time: 0, angle: 0 }, { time: 1, angle: 45 }] } } } }
})
const ATLAS = 'hero.png\nsize: 128,128\nbody\n  xy: 0, 0\n  size: 10, 10\n  orig: 10, 10\n  offset: 0, 0\n'
const DB = JSON.stringify({
  name: 'hero',
  armature: [
    {
      name: 'hero',
      frameRate: 24,
      bone: [{ name: 'root' }],
      slot: [{ name: 'body', parent: 'root' }],
      skin: [
        {
          name: 'default',
          slot: [{ name: 'body', display: [{ name: 'body', type: 'image', path: 'body' }] }]
        }
      ],
      animation: [
        {
          name: 'idle',
          duration: 24,
          bone: [{ name: 'root', rotateFrame: [{ duration: 24, rotate: 30, tweenEasing: 0 }] }]
        }
      ]
    }
  ]
})
const DB_TEX = JSON.stringify({
  name: 'hero',
  imagePath: 'hero.png',
  width: 128,
  height: 128,
  SubTexture: [{ name: 'body', x: 0, y: 0, width: 10, height: 10 }]
})

describe('拖入导入分派', () => {
  it('拖入文件夹会收集 json / atlas / png，导入 Spine 骨架和动画', async () => {
    files.clear()
    files.set('/assets/spine/hero.json', SPINE)
    files.set('/assets/spine/hero.atlas', ATLAS)
    files.set('/assets/spine/hero.png', 'x')
    const { importDroppedPaths } = await import('@editor/services/projectIo')
    const { useProjectStore } = await import('@editor/store/projectStore')
    const result = await importDroppedPaths(['/assets/spine'])
    expect(result.ok).toBe(true)
    expect(useProjectStore.getState().document.animations.map((a) => a.name)).toEqual(['idle'])
  })

  it('同目录有多份 Spine atlas 时优先取骨骼同名的一份', async () => {
    files.clear()
    files.set('/assets/mixed/other.atlas', ATLAS.replace('hero.png', 'other.png'))
    files.set('/assets/mixed/other.png', 'x')
    files.set('/assets/mixed/hero.json', SPINE)
    files.set('/assets/mixed/hero.atlas.txt', ATLAS)
    files.set('/assets/mixed/hero.png', 'x')
    const { importSpineFlow } = await import('@editor/services/projectIo')
    const { useProjectStore } = await import('@editor/store/projectStore')
    expect((await importSpineFlow('/assets/mixed/hero.json', 'newProject')).ok).toBe(true)
    expect(useProjectStore.getState().document.images.map((image) => image.path)).toEqual(['/assets/mixed/hero.png'])
  })

  it('跨目录拖入 Spine JSON 和 atlas 时从 atlas 所在目录读取图片', async () => {
    files.clear()
    files.set('/assets/skeleton/hero.json', SPINE)
    files.set('/assets/textures/hero.atlas', ATLAS)
    files.set('/assets/textures/hero.png', 'x')
    const { importDroppedPaths } = await import('@editor/services/projectIo')
    const { useProjectStore } = await import('@editor/store/projectStore')
    expect((await importDroppedPaths(['/assets/skeleton/hero.json', '/assets/textures/hero.atlas'])).ok).toBe(true)
    expect(useProjectStore.getState().document.images.map((image) => image.path)).toEqual(['/assets/textures/hero.png'])
  })

  it('DragonBones 图集 JSON 排在骨骼 JSON 前面时仍按内容识别', async () => {
    files.clear()
    files.set('/assets/db/hero_ske.json', DB)
    files.set('/assets/db/hero_tex.json', DB_TEX)
    files.set('/assets/db/hero.png', 'x')
    const { importDroppedPaths } = await import('@editor/services/projectIo')
    const { useProjectStore } = await import('@editor/store/projectStore')
    const result = await importDroppedPaths([
      '/assets/db/hero_tex.json',
      '/assets/db/hero_ske.json',
      '/assets/db/hero.png'
    ])
    expect(result.ok).toBe(true)
    expect(useProjectStore.getState().document.animations.map((a) => a.name)).toEqual(['idle'])
  })

  it('Spine 缺少同目录 atlas 时返回可读失败，不抛异常', async () => {
    files.clear()
    files.set('/assets/only/hero.json', SPINE)
    const { importDroppedPaths } = await import('@editor/services/projectIo')
    const result = await importDroppedPaths(['/assets/only/hero.json'])
    expect(result.ok).toBe(false)
    expect(result.message).toContain('atlas')
  })

  it('显式路径导入坏 JSON 返回解析失败提示', async () => {
    files.clear()
    files.set('/assets/bad/hero.json', '{ not json')
    const { importSpineFlow } = await import('@editor/services/projectIo')
    const result = await importSpineFlow('/assets/bad/hero.json', 'newProject')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('JSON 解析失败')
  })
})
