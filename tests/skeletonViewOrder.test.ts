import { describe, expect, it, vi } from 'vitest'
import { Container } from 'pixi.js'
import { SkeletonView } from '@render/skeletonView'
import { TextureStore } from '@render/material'
import { Skeleton } from '@core/model/skeleton'
import { resetWasmEngine } from '@editor/wasmEngine'
import { asset, bone, region, skin, slot } from './fixtures'

function twoGroupRuntime() {
  return asset(
    [bone('root', -1)],
    [slot('a', 0, { setupAttachment: 'ra' }), slot('b', 0, { setupAttachment: 'rb' })],
    [
      skin('default', [
        { slotName: 'a', attachments: [region('ra', 'texA', 2, 2)] },
        { slotName: 'b', attachments: [region('rb', 'texB', 2, 2)] }
      ])
    ],
    { textures: ['texA', 'texB'] }
  )
}

describe('SkeletonView 嵌套层重排优化', () => {
  it('内容没变的 setNestedViews 不重排子节点；update 分组数不变时也不再 orderChildren', () => {
    resetWasmEngine()
    const runtime = twoGroupRuntime()
    const skeleton = new Skeleton(runtime)
    skeleton.updateFk(0)
    const view = new SkeletonView(runtime, new TextureStore(), '')
    try {
      const first = view.update(skeleton)
      expect(first?.groups.length).toBe(2)
      const meshA = view.container.children[0]
      const meshB = view.container.children[1]

      const nested = new Container()
      const addChildAt = vi.spyOn(view.container, 'addChildAt')
      // 首次设置：插在第 0 组之前
      expect(view.setNestedViews([{ layer: 0, order: 0, container: nested }])).toBe(true)
      expect(view.container.children).toEqual([nested, meshA, meshB])
      expect(addChildAt).toHaveBeenCalled()

      // 完全相同再设一次：不分配、不重排
      addChildAt.mockClear()
      expect(view.setNestedViews([{ layer: 0, order: 0, container: nested }])).toBe(false)
      expect(addChildAt).not.toHaveBeenCalled()

      // 重新标记脏并更新（分组拓扑没变）：不再触发 orderChildren
      view.markDirty()
      view.update(skeleton)
      expect(addChildAt).not.toHaveBeenCalled()

      // 改层号：重排到第 1 组之后
      expect(view.setNestedViews([{ layer: 1, order: 0, container: nested }])).toBe(true)
      expect(view.container.children).toEqual([meshA, nested, meshB])

      // 同层两个容器按 order 排序
      const second = new Container()
      expect(
        view.setNestedViews([
          { layer: 1, order: 2, container: nested },
          { layer: 1, order: 1, container: second }
        ])
      ).toBe(true)
      expect(view.container.children).toEqual([meshA, second, nested, meshB])

      // 清空：嵌套容器摘掉，只剩网格
      expect(view.setNestedViews([])).toBe(true)
      expect(view.container.children).toEqual([meshA, meshB])
      expect(nested.parent).toBeNull()
      expect(second.parent).toBeNull()
    } finally {
      view.destroy()
    }
  })
})
