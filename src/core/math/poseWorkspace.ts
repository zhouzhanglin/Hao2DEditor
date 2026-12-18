import type { FkBone } from './fk'

/**
 * 运行期姿态工作区。
 *
 * WASM 可用时，这些 TypedArray 直接指向 WASM 线性内存，`Skeleton` 读写它们
 * 不需要在每次 `updateFk` 时整份拷贝；JS 模式下仍使用普通数组。
 */
export interface PoseWorkspace {
  /** WASM 工作区句柄（0 / 未提供表示纯 JS 实现） */
  readonly wasmHandle?: number
  readonly localPos: Float32Array
  readonly localRot: Float32Array
  readonly localScale: Float32Array
  readonly localShear: Float32Array
  readonly world: Float32Array
  readonly worldRot: Float32Array
  readonly worldScale: Float32Array
  /** WASM memory grow 后由引擎调用，通知持有这些数组的 Skeleton 换新视图 */
  onRefresh?: (workspace: PoseWorkspace) => void
  update(start: number): void
  destroy(): void
}

export type PoseWorkspaceFactory = (
  bones: readonly FkBone[],
  boneCount: number
) => PoseWorkspace | null

let factory: PoseWorkspaceFactory | null = null

export function setPoseWorkspaceFactory(next: PoseWorkspaceFactory | null): void {
  factory = next
}

export function createPoseWorkspace(
  bones: readonly FkBone[],
  boneCount: number
): PoseWorkspace | null {
  return factory ? factory(bones, boneCount) : null
}
