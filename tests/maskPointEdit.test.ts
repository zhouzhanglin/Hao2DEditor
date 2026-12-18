import { describe, expect, it } from 'vitest'
import { createAuthoringSlot, createEmptyDocument } from '@core/model/authoring'
import { createClippingAttachment } from '@editor/commands/authoringCommands'
import {
  deleteSelectedMaskPoint,
  isDragging,
  toolPointerDown,
  toolPointerMove,
  toolPointerUp
} from '@editor/tools/authoringTools'
import type { PointerInfo, ToolHost } from '@editor/tools/authoringTools'
import { useProjectStore } from '@editor/store/projectStore'
import { useSelectionStore } from '@editor/store/selectionStore'
import { useModeStore } from '@editor/store/modeStore'
import { useToolStore } from '@editor/store/toolStore'
import type { EditorScene } from '@editor/scene'

function sceneWithMaskPoint(index: number) {
  let state = {
    maskPoint: { slot: 'mask', attachment: 'mask', index }
  } as unknown as EditorScene['state']
  const messages: string[] = []
  const scene = {
    get state() {
      return state
    },
    setViewState(patch: Partial<EditorScene['state']>) {
      state = { ...state, ...patch } as EditorScene['state']
    },
    setDocument() {},
    refresh() {}
  } as unknown as EditorScene
  return {
    scene,
    status: (text: string) => messages.push(text),
    messages,
    picked: () => state.maskPoint
  }
}

function setupProject() {
  const doc = createEmptyDocument('mask-point')
  doc.bones.push({
    name: 'root',
    parent: '',
    localPosition: { x: 0, y: 0 },
    rotation: 0,
    localScale: { x: 1, y: 1 },
    localShear: { x: 0, y: 0 },
    inheritRotation: true,
    inheritScale: true,
    length: 20,
    color: '#F97316',
    locked: false
  })
  doc.slots.push(createAuthoringSlot({ name: 'mask', bone: 'root', zOrder: 0 }))
  createClippingAttachment(doc, 'mask', {
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 }
    ]
  })
  useProjectStore.setState({ document: doc })
  useSelectionStore.getState().selectAttachment('mask', 'mask')
  useModeStore.setState({ mode: 'pose' })
  useToolStore.setState({ tool: 'mask' })
  return doc
}

/** 只喂遮罩工具用到的少量字段；extra 用来补插入 / 拾取需要的场景方法 */
function fakeHost(
  mode: 'pose' | 'animate',
  patch: Partial<EditorScene['state']> = {},
  extra: Record<string, unknown> = {}
) {
  let state = { ...patch } as EditorScene['state']
  const messages: string[] = []
  const scene = {
    runtime: {},
    get state() {
      return state
    },
    viewport: { pixelsToWorld: () => 1 },
    setViewState(next: Partial<EditorScene['state']>) {
      state = { ...state, ...next } as EditorScene['state']
    },
    markDirty() {},
    setDocument() {},
    refresh() {},
    ...extra
  } as unknown as EditorScene
  const host = {
    scene,
    selection: useSelectionStore.getState(),
    tools: useToolStore.getState(),
    mode,
    time: 0,
    status: (text: string) => messages.push(text)
  } as unknown as ToolHost
  return { host, messages, state: () => state }
}

const pointer = (x: number, y: number): PointerInfo => ({
  world: { x, y },
  shift: false,
  ctrl: false,
  alt: false
})

/** 给当前文档加一条空动画：Animate 拖点写 FFD 需要它 */
function addAnimation(name = 'idle') {
  useProjectStore.getState().document.animations.push({
    name,
    duration: 1,
    bones: [],
    slots: [],
    deforms: [],
    drawOrder: [],
    events: [],
    constraints: []
  })
}

/** Animate 拖点写 FFD 用到的场景字段（真场景里由运行时 / 网格提供） */
function ffdScene(square: Float32Array) {
  return {
    currentAnimation: 'idle',
    runtime: { slotIndex: { mask: 0 }, skeleton: { slotDisplayIndex: [0] } },
    maskWorldPointsAt: () => square,
    attachmentAt: () => {
      const attachment = useProjectStore.getState().document.skins[0]!.slots[0]!.attachments[0]!
      return { name: 'mask', vertices: new Float32Array(attachment.vertices.length * 2) }
    },
    attachmentWorldAt: () =>
      new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    meshResult: {}
  }
}

describe('遮罩控制点编辑', () => {
  it('Delete 删除当前选中的控制点，并清空选中下标', () => {
    const doc = setupProject()
    const h = sceneWithMaskPoint(1)
    expect(deleteSelectedMaskPoint(h.scene, h.status)).toBe(true)
    const updated = useProjectStore.getState().document
    expect(updated.skins[0]!.slots[0]!.attachments[0]!.vertices).toHaveLength(3)
    expect(h.picked()).toBeNull()
    expect(h.messages.at(-1)).toContain('已删除')
  })

  it('少于 3 个点时拒绝删除', () => {
    const doc = setupProject()
    const attachment = doc.skins[0]!.slots[0]!.attachments[0]!
    attachment.vertices.splice(3)
    const h = sceneWithMaskPoint(0)
    expect(deleteSelectedMaskPoint(h.scene, h.status)).toBe(true)
    expect(attachment.vertices).toHaveLength(3)
    expect(h.messages.at(-1)).toContain('至少保留 3 个')
  })

  it('选中了别的对象时，不删除隐藏的遮罩点', () => {
    setupProject()
    useSelectionStore.getState().selectBone('root')
    const h = sceneWithMaskPoint(0)
    expect(deleteSelectedMaskPoint(h.scene, h.status)).toBe(false)
    expect(h.picked()).toBeNull()
  })

  it('Animate 态 Delete 也能删除控制点', () => {
    setupProject()
    useModeStore.setState({ mode: 'animate' })
    const h = sceneWithMaskPoint(1)
    expect(deleteSelectedMaskPoint(h.scene, h.status)).toBe(true)
    expect(useProjectStore.getState().document.skins[0]!.slots[0]!.attachments[0]!.vertices).toHaveLength(3)
    expect(h.picked()).toBeNull()
  })

  it('Animate 态点遮罩边线也能插入控制点，并进入 FFD 拖拽', () => {
    setupProject()
    addAnimation('idle')
    useModeStore.setState({ mode: 'animate' })
    // 正方形遮罩：(50, 0) 落在 0 号边上，离四个角都够远
    const square = new Float32Array([0, 0, 100, 0, 100, 100, 0, 100])
    const h = fakeHost('animate', { pendingMaskPath: null, maskPoint: null }, {
      ...ffdScene(square),
      worldToSlotBoneLocal: (_slot: string, point: { x: number; y: number }) => ({ ...point })
    })
    expect(toolPointerDown(h.host, pointer(50, 0))).toBe(true)
    expect(useProjectStore.getState().document.skins[0]!.slots[0]!.attachments[0]!.vertices).toHaveLength(5)
    expect(isDragging()).toBe(true)
    toolPointerUp(h.host)
    expect(isDragging()).toBe(false)
  })

  it('Animate 态拖点写 FFD 帧，不移动绑定点', () => {
    setupProject()
    addAnimation('idle')
    useModeStore.setState({ mode: 'animate' })
    const square = new Float32Array([0, 0, 100, 0, 100, 100, 0, 100])
    const h = fakeHost('animate', { pendingMaskPath: null, maskPoint: null }, ffdScene(square))
    // 点中 0 号角点后拖到 (10,10)：只写当前帧的 FFD，多边形本身不动
    expect(toolPointerDown(h.host, pointer(0, 0))).toBe(true)
    expect(h.state().maskPoint).toMatchObject({ index: 0 })
    toolPointerMove(h.host, pointer(10, 10))
    const doc = useProjectStore.getState().document
    const frame = doc.animations[0]!.deforms[0]!.frames[0]!
    expect(frame.offsets.slice(0, 2)).toEqual([10, 10])
    expect(doc.skins[0]!.slots[0]!.attachments[0]!.vertices[0]).toMatchObject({ x: 0, y: 0 })
    toolPointerUp(h.host)
  })

  it('Animate 态不能继续绘制新建遮罩的草稿', () => {
    setupProject()
    useModeStore.setState({ mode: 'animate' })
    const draft = {
      slot: 'mask',
      target: '',
      points: [{ x: 0, y: 0 }, { x: 100, y: 0 }],
      cursor: null,
      baseCount: 2
    }
    const h = fakeHost('animate', { pendingMaskPath: draft })
    expect(toolPointerDown(h.host, pointer(50, 50))).toBe(true)
    expect(h.messages.at(-1)).toContain('草稿')
    // 草稿点一个都没加：拒绝发生在写状态之前
    expect(h.state().pendingMaskPath?.points).toHaveLength(2)
  })
})
