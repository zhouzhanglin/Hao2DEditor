/**
 * 自动权重 WASM 内核钩子。
 *
 * WASM 可用时 `autoWeights` 把距离/热扩散/表面距离求解交给 Rust；
 * 写回 `EditorDocument`、`sameWeights` 比较和 `onDegrade` 提示仍由 JS 负责。
 * 内核返回 null 时调用方回退到同文件外的 JS 参考实现。
 */
export interface AutoWeightBoneSegment {
  ax: number
  ay: number
  bx: number
  by: number
}

export interface AutoWeightGroupInput {
  /** 原始顶点下标（与 xs/ys 一一对应） */
  vertices: number[]
  xs: number[]
  ys: number[]
  /** 原始顶点下标组成的三元组 */
  triangles: readonly number[]
}

export interface AutoWeightRequest {
  method: 'heat' | 'geodesic' | 'distance'
  falloff: number
  maxBones: number
  heatBudget: number
  bones: ReadonlyArray<AutoWeightBoneSegment>
  groups: ReadonlyArray<AutoWeightGroupInput>
}

export interface AutoWeightPlanEntry {
  vertex: number
  /** 请求里 bones 数组的下标 */
  bones: number[]
  weights: number[]
}

export interface AutoWeightPlanGroup {
  degraded: boolean
  vertexCount: number
  triangleCount: number
  entries: AutoWeightPlanEntry[]
}

export interface AutoWeightPlan {
  groups: AutoWeightPlanGroup[]
}

export type AutoWeightKernel = (request: AutoWeightRequest) => AutoWeightPlan | null

let kernel: AutoWeightKernel | null = null

export function setAutoWeightKernel(next: AutoWeightKernel | null): void {
  kernel = next
}

export function getAutoWeightKernel(): AutoWeightKernel | null {
  return kernel
}
