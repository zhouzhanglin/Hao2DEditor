import { describe, expect, it } from 'vitest'
import { parseDocument, serializeDocument } from '@core/codec/projectJson'
import { assetFromJson } from '@core/runtime/loader'
import type { RuntimeSkeJson } from '@core/codec/runtimeSkeJson'
import { BlendMode } from '@core/model/types'
import { CURRENT_SCHEMA_VERSION, createEmptyDocument } from '@core/model/authoring'

/** 最小 v1 工程：三个插槽分别用旧 Mask(5) / Below(6) / None(7) */
function legacyProject(): string {
  return JSON.stringify({
    schemaVersion: 1,
    armatureName: 'legacy',
    frameRate: 30,
    bones: [{ name: 'root', parent: '', localPosition: { x: 0, y: 0 }, rotation: 0 }],
    slots: [
      { name: 'a', bone: 'root', blendMode: 5 },
      { name: 'b', bone: 'root', blendMode: 6 },
      { name: 'c', bone: 'root', blendMode: 7 }
    ],
    skins: [{ name: 'default', slots: [] }],
    constraints: [],
    animations: [],
    images: []
  })
}

describe('工程 schema v1 → v2 迁移', () => {
  it('旧 Mask 变 Normal，Below / None 各前移一位', () => {
    const parsed = parseDocument(legacyProject())
    const slots = parsed.document.slots
    expect(slots[0]!.blendMode).toBe(BlendMode.Normal)
    expect(slots[1]!.blendMode).toBe(BlendMode.Below)
    expect(slots[2]!.blendMode).toBe(BlendMode.None)
    expect(parsed.warnings.some((text) => text.includes('Mask'))).toBe(true)
  })

  it('写出一律是新版本号', () => {
    const doc = createEmptyDocument()
    expect(doc.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
    expect(JSON.parse(serializeDocument(doc)).schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
  })
})

/** 旧工程里的「可见性轨道」：已从模型移除，读入时并入显示轨道 */
function legacyVisibleProject(visible: Array<{ time: number; value: number }>, display = true): string {
  return JSON.stringify({
    schemaVersion: 2,
    armatureName: 'legacy',
    bones: [{ name: 'root', parent: '', localPosition: { x: 0, y: 0 }, rotation: 0 }],
    slots: [{ name: 'hand', bone: 'root', attachment: 'sword' }],
    skins: [
      {
        name: 'default',
        slots: [
          {
            slot: 'hand',
            attachments: [
              { name: 'sword', type: 'region', width: 10, height: 10 },
              { name: 'shield', type: 'region', width: 10, height: 10 }
            ]
          }
        ]
      }
    ],
    constraints: [],
    animations: [
      {
        name: 'idle',
        duration: 1,
        bones: [],
        slots: [
          {
            slot: 'hand',
            color: [],
            displayIndex: display ? [{ time: 0, value: 1, easing: 1, curve: null }] : [],
            displayAttachment: display ? ['shield'] : [],
            visible
          }
        ],
        deforms: [],
        drawOrder: [],
        events: [],
        constraints: []
      }
    ],
    images: []
  })
}

describe('旧可见性轨道 → 显示轨道迁移', () => {
  it('false 转成「不显示」帧，true 恢复当时该显示的附件', () => {
    const parsed = parseDocument(
      legacyVisibleProject([
        { time: 0.25, value: 0 },
        { time: 0.75, value: 1 }
      ])
    )
    const track = parsed.document.animations[0]!.slots[0]!
    expect(track.displayIndex.map((frame) => frame.time)).toEqual([0, 0.25, 0.75])
    expect(track.displayIndex.map((frame) => frame.value)).toEqual([1, -1, 1])
    expect(track.displayAttachment).toEqual(['shield', '', 'shield'])
    expect('visible' in track).toBe(false)
    expect(parsed.warnings.some((text) => text.includes('可见性轨道已迁移'))).toBe(true)
  })

  it('前面没有显示帧时，true 回落到 setup 附件', () => {
    const parsed = parseDocument(legacyVisibleProject([{ time: 0.5, value: 1 }], false))
    const track = parsed.document.animations[0]!.slots[0]!
    expect(track.displayIndex).toHaveLength(1)
    expect(track.displayIndex[0]!.value).toBe(0)
    expect(track.displayAttachment[0]).toBe('sword')
  })

  it('写回工程后不再出现 visible 字段', () => {
    const parsed = parseDocument(legacyVisibleProject([{ time: 0.5, value: 0 }]))
    const raw = JSON.parse(serializeDocument(parsed.document))
    expect(raw.animations[0].slots[0].visible).toBeUndefined()
  })

  it('setup 附件名带皮肤前缀时仍解析到正确下标', () => {
    const raw = JSON.parse(legacyVisibleProject([{ time: 0, value: 1 }], false))
    raw.slots[0].attachment = 'sword'
    raw.skins[0].slots[0].attachments = [{ name: 'goblin/sword' }, { name: 'goblin/shield' }]
    const track = parseDocument(JSON.stringify(raw)).document.animations[0]!.slots[0]!
    expect(track.displayIndex[0]!.value).toBe(0)
    expect(track.displayAttachment[0]).toBe('sword')
  })

  it('换装插槽 setup 为空时回落到当前皮肤的第一个附件（与运行期一致）', () => {
    const raw = JSON.parse(legacyVisibleProject([{ time: 0, value: 1 }], false))
    raw.slots = [{ name: 'weapon', bone: 'root' }]
    raw.skins = [
      { name: 'default', slots: [] },
      {
        name: 'goblin',
        slots: [{ slot: 'weapon', attachments: [{ name: 'gun' }, { name: 'sword' }] }]
      }
    ]
    raw.editorMeta = { activeSkin: 'goblin' }
    raw.animations[0].slots[0].slot = 'weapon'
    const track = parseDocument(JSON.stringify(raw)).document.animations[0]!.slots[0]!
    expect(track.displayIndex[0]!.value).toBe(0)
    expect(track.displayAttachment[0]).toBe('gun')
  })
})

describe('旧 .ske 的可见性轨道', () => {
  it('加载时并入显示轨道，display 恢复 setup 附件', () => {
    const ske = {
      format: 'hao2d-ske',
      version: 3,
      armatureName: 'a',
      frameRate: 30,
      ppu: 100,
      atlas: 'a.atlas',
      dataType: 0,
      textureNames: [],
      bones: [],
      slots: [{ name: 'hand', setupAttachment: 'sword', defaultDisplayIndex: -1 }],
      skins: [
        {
          name: 'default',
          slots: [{ slotName: 'hand', attachments: [{ name: 'sword' }, { name: 'shield' }] }]
        }
      ],
      constraints: [],
      animations: [
        {
          name: 'idle',
          duration: 1,
          bones: [],
          slots: [
            {
              slotIndex: 0,
              color: [],
              displayIndex: [],
              displayAttachment: [],
              visible: [{ time: 0.5, value: 1, easing: 1, curve: null }],
              subArmature: []
            }
          ],
          deforms: [],
          drawOrder: [],
          events: [],
          iks: [],
          constraints: [],
          physics: []
        }
      ],
      bindposes: []
    } as unknown as RuntimeSkeJson
    const asset = assetFromJson(ske, null)
    const track = asset.animations[0]!.slots[0]!
    expect(track.displayIndex.map((frame) => [frame.time, frame.value])).toEqual([[0.5, 0]])
    expect(track.displayAttachment).toEqual(['sword'])
    expect('visible' in track).toBe(false)
  })
})
