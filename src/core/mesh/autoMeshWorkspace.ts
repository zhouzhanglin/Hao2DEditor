import type { AlphaMask, AutoMeshResult, UvRect } from './autoMesh'

/**
 * 自动网格 WASM 内核钩子。
 *
 * `status: 'empty'` 表示 Rust 侧按同一套算法判定为无网格（对应 `buildAutoMesh` 返回 null）；
 * `status: 'error'` 或抛错时调用方回退到 JS 参考实现。
 */
export interface AutoMeshKernelInput {
  mask: AlphaMask
  threshold: number
  limit: number
  divisions: number
  maxVertices: number
  size: { x: number; y: number }
  uvRect: UvRect
}

export type AutoMeshKernelResult =
  | { status: 'mesh'; mesh: AutoMeshResult }
  | { status: 'empty' }
  | { status: 'error' }

export type AutoMeshKernel = (input: AutoMeshKernelInput) => AutoMeshKernelResult

let kernel: AutoMeshKernel | null = null

export function setAutoMeshKernel(next: AutoMeshKernel | null): void {
  kernel = next
}

export function getAutoMeshKernel(): AutoMeshKernel | null {
  return kernel
}
