import type { RuntimeAsset, RuntimeMaps } from '../model/asset'
import type { Skeleton } from '../model/skeleton'
import type { RGBA } from '../model/types'
import type { MeshBuildResult } from './meshBuilder'

/**
 * WASM 蒙皮/网格构建工作区。
 *
 * WASM 可用时 `MeshBuilder.build()` 委托给它，输出缓冲直接指向 WASM 线性内存；
 * 不可用时 `createMeshScene()` 返回 null，走 `MeshBuilder` 的 JS 参考实现。
 */
export interface MeshScene {
  build(
    skeleton: Skeleton,
    tint: RGBA,
    isolateSlot: number,
    isolateDisplay: number
  ): MeshBuildResult
  readonly hadWeightedMesh: boolean
  readonly isDisposed: boolean
  dispose(): void
}

export type MeshSceneFactory = (
  asset: RuntimeAsset,
  maps: RuntimeMaps,
  skinName: string
) => MeshScene | null

let factory: MeshSceneFactory | null = null

export function setMeshSceneFactory(next: MeshSceneFactory | null): void {
  factory = next
}

export function createMeshScene(
  asset: RuntimeAsset,
  maps: RuntimeMaps,
  skinName: string
): MeshScene | null {
  return factory ? factory(asset, maps, skinName) : null
}
