import { describe, expect, it } from 'vitest'
import { selectInitialPreviewSkeleton } from '@editor/services/previewSelection'

describe('initial preview skeleton', () => {
  it('opens the active skeleton when the first skeleton is empty, without changing nested IDs', () => {
    const skeletons = [
      { id: 's0', name: 'empty', nested: [] },
      { id: 's1', name: 'character', nested: [{ id: 's2' }] },
      { id: 's2', name: 'child', nested: [] }
    ]
    const preview = selectInitialPreviewSkeleton(skeletons, 's1')
    expect(preview.map((entry) => entry.id)).toEqual(['s1', 's0', 's2'])
    expect(preview[0].nested[0].id).toBe(preview[2].id)
    expect(skeletons.map((entry) => entry.id)).toEqual(['s0', 's1', 's2'])
  })

  it('keeps original order when the active skeleton is first or missing', () => {
    const skeletons = [{ id: 's0' }, { id: 's1' }]
    expect(selectInitialPreviewSkeleton(skeletons, 's0')).toEqual(skeletons)
    expect(selectInitialPreviewSkeleton(skeletons, 'missing')).toEqual(skeletons)
    expect(selectInitialPreviewSkeleton([], 's0')).toEqual([])
  })
})
