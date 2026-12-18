import type { IntKeyframe } from '../model/animation'
import type { RuntimeAsset } from '../model/asset'
import { findAttachmentIndex } from '../model/asset'
import type { SkinData, SlotData } from '../model/types'

/** setup pose 里该插槽显示的内容（下标 + 附件名；空名 = 不显示） */
export interface SetupDisplay {
  index: number
  name: string
}

/**
 * 运行期插槽的 setup 显示项。
 *
 * 口径必须和 `buildRuntimeMaps` 完全一致，否则迁移出来的显示帧在 Unity / 运行库里
 * 会指到 -1（表现为「编辑器里看得到，导出后第一个显示对象不见了」）：
 * - 附件名按「基底皮肤 + 当前皮肤」合并后的列表解析，**兼容换装皮肤的 `皮肤名/` 前缀**；
 * - setup 附件为空、基底皮肤里也没有这个插槽时，运行期默认显示第一个附件（换装武器），
 *   这里同样回落到下标 0，而不是 -1。
 */
export function setupDisplayFor(
  slot: SlotData | undefined,
  skins: readonly SkinData[],
  baseSkinIndex = 0,
  overlaySkinName = ''
): SetupDisplay {
  const fallback = slot?.defaultDisplayIndex ?? -1
  if (!slot) return { index: fallback, name: '' }

  const base = skins[baseSkinIndex] ?? skins.find((skin) => skin.name === 'default') ?? skins[0]
  const overlay =
    overlaySkinName && overlaySkinName !== base?.name
      ? skins.find((skin) => skin.name === overlaySkinName)
      : undefined

  // 合并后的附件列表（同名覆盖原下标、新附件追加到末尾），与 buildRuntimeMaps 一致
  const merged: Array<{ name: string }> = []
  for (const skin of [base, overlay]) {
    const skinSlot = skin?.slots.find((item) => item.slotName === slot.name)
    for (const attachment of skinSlot?.attachments ?? []) {
      const at = merged.findIndex((item) => item.name === attachment.name)
      if (at >= 0) merged[at] = attachment
      else merged.push(attachment)
    }
  }

  const name = slot.setupAttachment
  if (name) {
    const map = new Map<string, number>()
    merged.forEach((item, index) => {
      if (item.name) map.set(item.name, index)
    })
    const index = findAttachmentIndex(map, name)
    return index !== undefined ? { index, name } : { index: fallback, name }
  }

  const baseHasSlot = base?.slots.some((item) => item.slotName === slot.name) ?? false
  if (fallback < 0 && !baseHasSlot && merged.length > 0) {
    return { index: 0, name: merged[0].name }
  }
  return { index: fallback, name: '' }
}

/**
 * 旧版「可见性轨道」→「显示轨道」迁移。
 *
 * 可见性轨道已从数据模型里移除：显示 / 隐藏统一由 display 轨道的下标表达
 * （`-1` = 这一帧起不显示）。读旧工程 / 旧二进制时把 visible 帧并入 display 帧：
 *
 * - `visible = false` → 显示下标 `-1`、附件名空串（该时刻起不绘制）；
 * - `visible = true`  → 恢复该时刻「显示轨道本来给出的内容」：取此前最近的显示帧
 *   （即使那帧本身是 -1，也保持不显示 —— 显示轨道说了算）；没有显示帧就用 setup 附件。
 *
 * 时间相同的显示帧会被覆盖（旧运行期里 visible 帧后采样、优先级更高）。
 * 没有可见性帧时返回 `null`，调用方保持原数组不动。
 */
export function migrateVisibleTrack(
  displayIndex: readonly IntKeyframe[],
  displayAttachment: readonly string[],
  visible: readonly IntKeyframe[],
  setup: SetupDisplay
): { displayIndex: IntKeyframe[]; displayAttachment: string[] } | null {
  if (visible.length === 0) return null

  const pairs = displayIndex.map((frame, index) => ({
    frame: { ...frame },
    name: displayAttachment[index] ?? ''
  }))
  pairs.sort((left, right) => left.frame.time - right.frame.time)
  // 「显示」轨道原本的内容：visible = true 时要恢复的就是它（不受本次迁移插入的隐藏帧影响）
  const source = pairs.map((pair) => ({ time: pair.frame.time, value: pair.frame.value, name: pair.name }))

  const ordered = [...visible].sort((left, right) => left.time - right.time)
  for (const frame of ordered) {
    let value = -1
    let name = ''
    if (frame.value > 0) {
      // `source` 已按时间排序：反向找「这一帧之前最后一个显示帧」
      const shown = [...source].reverse().find((item) => item.time <= frame.time + 1e-6)
      if (shown) {
        value = shown.value
        name = shown.name
      } else {
        value = setup.index
        name = setup.name
      }
    }
    const existing = pairs.find((pair) => Math.abs(pair.frame.time - frame.time) < 1e-4)
    if (existing) {
      existing.frame.value = value
      existing.frame.easing = 1
      existing.frame.curve = null
      existing.name = name
    } else {
      pairs.push({ frame: { time: frame.time, value, easing: 1, curve: null }, name })
    }
  }

  pairs.sort((left, right) => left.frame.time - right.frame.time)
  return {
    displayIndex: pairs.map((pair) => pair.frame),
    displayAttachment: pairs.map((pair) => pair.name)
  }
}

/**
 * 就地迁移一份运行期资产里的旧可见性轨道（`.ske` 等把动画原样存成 JSON 的格式）。
 * 迁移后删掉 `visible` 字段，避免后续代码再把它当成有效轨道。
 */
export function migrateAssetVisibleTracks(asset: RuntimeAsset): void {
  for (const anim of asset.animations) {
    for (const track of anim.slots) {
      const legacy = (track as unknown as { visible?: IntKeyframe[] }).visible
      if (!legacy || legacy.length === 0) {
        delete (track as unknown as { visible?: unknown }).visible
        continue
      }
      const slot = asset.slots[track.slotIndex]
      const migrated = migrateVisibleTrack(
        track.displayIndex,
        track.displayAttachment,
        legacy,
        setupDisplayFor(slot, asset.skins, asset.defaultSkinIndex, asset.defaultSkin)
      )
      if (migrated) {
        track.displayIndex = migrated.displayIndex
        track.displayAttachment = migrated.displayAttachment
      }
      delete (track as unknown as { visible?: unknown }).visible
    }
  }
}
