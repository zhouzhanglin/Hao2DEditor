/**
 * 预览首先打开编辑器当前骨架。保留原有 ID，供嵌套骨架引用使用。
 * 找不到当前骨架时保留原顺序，兼容旧工程。
 */
export function selectInitialPreviewSkeleton<T extends { id: string }>(
  skeletons: readonly T[],
  activeId: string
): T[] {
  const index = skeletons.findIndex((entry) => entry.id === activeId)
  if (index <= 0) return [...skeletons]
  return [skeletons[index], ...skeletons.slice(0, index), ...skeletons.slice(index + 1)]
}
