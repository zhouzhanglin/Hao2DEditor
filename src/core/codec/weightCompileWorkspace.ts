/**
 * 权重编译打包 WASM 内核钩子。
 *
 * 语义对应 `src/core/codec/compile.ts` 的 `normalizeWeights` + `packVertex`：
 * top-4 归并、归一化，以及按 bindpose 反算每根骨骼局部坐标。
 * 内核返回 null 时 `compile.ts` 回退到原 JS 实现。
 */
export interface WeightPackRequest {
  /** 顶点原始坐标（2 个 f64 / 顶点） */
  vertices: Float64Array
  /** 每个顶点有效权重条数 */
  counts: Uint32Array
  /** 有效权重的骨骼下标（按顶点顺序排列，总长等于 counts 之和） */
  boneIndices: Int32Array
  /** 有效权重的权重值 */
  weights: Float64Array
  /** 附件局部矩阵（列主序 4×4，f32 精度，与 JS trs/mulInto 一致） */
  localMatrix: Float32Array
  /** 骨骼绑定矩阵（16 f32 / 骨骼） */
  bindposes: Float32Array
  /** 插槽所在骨骼下标；无效时为 -1 */
  slotBone: number
}

export interface WeightPackResult {
  /** 每顶点 4 个骨骼下标 */
  bones: Int32Array
  /** 每顶点 12 个 f64：lx0,ly0,lx1,ly1,lx2,ly2,lx3,ly3,w0,w1,w2,w3 */
  values: Float64Array
}

export type WeightPackKernel = (request: WeightPackRequest) => WeightPackResult | null

let kernel: WeightPackKernel | null = null

export function setWeightPackKernel(next: WeightPackKernel | null): void {
  kernel = next
}

export function getWeightPackKernel(): WeightPackKernel | null {
  return kernel
}
