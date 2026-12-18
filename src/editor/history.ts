import type { EditorDocument } from '@core/model/authoring'

/**
 * 撤销快照 = **整个项目**：全部骨架 + 当前骨架下标 + 图片池。
 *
 * 以前只存「当前文档」。一个项目可以有多个骨架之后，只存文档会让
 * 「新建 / 删除 / 重命名骨架」无法撤销，也会在切换骨架之后把别的骨架的内容撤回来。
 */
export interface ProjectSnapshot {
  document: EditorDocument
  skeletons: EditorDocument[]
  activeSkeleton: number
}

export interface HistoryEntry {
  label: string
  snapshot: ProjectSnapshot
}

function clone<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * 撤销 / 重做栈。
 *
 * 采用「编辑前快照 + 容量上限」策略：工程文档是纯数据（数组 / 对象 / 字符串），
 * 快照比 patch 更简单可靠，且不会因漏记字段导致撤销后状态不一致。
 * 拖拽等连续操作通过 `begin` / `end` 合并成单条记录。
 */
export class History {
  private past: HistoryEntry[] = []
  private future: HistoryEntry[] = []
  private pending: HistoryEntry | null = null
  /**
   * 事务期间是否真的写过文档。
   *
   * 很多交互是「按下就 begin、松开就 end」，但按下到松开之间可能**一个字都没改**
   *（在骨骼上点一下只是选中、在滑杆上点一下没拖动）。这种空事务若照样入栈，
   * 撤销栈顶就会多出一条「改了和没改一样」的记录 —— 用户按 Ctrl+Z 看不到任何变化，
   * 以为撤销坏了。所以只有 `markChanged()` 过的 pending 才会在 `end()` 时落成记录。
   */
  private pendingChanged = false

  constructor(private readonly limit = 80) {}

  get canUndo(): boolean {
    return this.past.length > 0
  }

  get canRedo(): boolean {
    return this.future.length > 0
  }

  get undoLabel(): string | null {
    return this.past.length > 0 ? this.past[this.past.length - 1].label : null
  }

  get redoLabel(): string | null {
    return this.future.length > 0 ? this.future[this.future.length - 1].label : null
  }

  /**
   * 记一条编辑记录（传入**修改前**的项目快照）。
   *
   * 事务（`begin` … `end`）期间不单独记：整段连续操作由 pending 合并成一条，
   * 否则一次拖拽会在撤销栈里塞进几十条等价记录。
   */
  push(label: string, before: ProjectSnapshot): void {
    if (this.pending) return
    this.past.push({ label, snapshot: clone(before) })
    if (this.past.length > this.limit) this.past.shift()
    this.future.length = 0
  }

  /** 连续操作的起点（拖拽 / 批量命令开始）；重复调用只保留第一次 */
  begin(label: string, before: ProjectSnapshot): void {
    if (this.pending) return
    this.pending = { label, snapshot: clone(before) }
    this.pendingChanged = false
  }

  /**
   * 事务期间的写入通知：调用方（`update` / `updateSilent` / `runCommand`）每真正改一次文档就叫一下，
   * `end()` 据此决定要不要留记录。不在事务里调用没有副作用。
   */
  markChanged(): void {
    if (this.pending) this.pendingChanged = true
  }

  /**
   * 连续操作的终点（拖拽 / 批量命令结束）；把整段操作合并成一条记录。
   * 返回是否真的记了一条 —— 整段没写过文档的空事务直接丢弃，不留空的撤销步。
   */
  end(): boolean {
    if (!this.pending) return false
    const entry = this.pending
    const changed = this.pendingChanged
    this.pending = null
    this.pendingChanged = false
    if (!changed) return false
    this.push(entry.label, entry.snapshot)
    return true
  }

  cancelPending(): void {
    this.pending = null
    this.pendingChanged = false
  }

  /**
   * 放弃事务：取出 pending 快照（调用方拿它把文档恢复回 `begin` 时的状态）并清空 pending。
   * `/batch` 批量执行中途失败时走这里 —— 不留半套改动，也不留撤销记录。
   */
  takePending(): ProjectSnapshot | null {
    const pending = this.pending
    this.pending = null
    this.pendingChanged = false
    return pending ? pending.snapshot : null
  }

  /**
   * 撤销 / 重做前先把未收尾的事务丢掉。
   *
   * 正常情况下 `begin` … `end` 成对出现，走到这里 pending 是空的；一旦某条交互丢了 pointerup
   * （指针在窗口外松开、组件在拖动中被卸载），pending 会一直挂着，之后所有 `push` 都会被合并掉 ——
   * 用户看到的就是「随便改了什么，Ctrl+Z 都撤不回去」。撤销本身代表「结束当前操作」，
   * 所以这里顺手清掉，保证撤销永远按最近一条**真实**编辑走。
   */
  undo(current: ProjectSnapshot): ProjectSnapshot | null {
    this.cancelPending()
    const entry = this.past.pop()
    if (!entry) return null
    this.future.push({ label: entry.label, snapshot: clone(current) })
    return entry.snapshot
  }

  redo(current: ProjectSnapshot): ProjectSnapshot | null {
    this.cancelPending()
    const entry = this.future.pop()
    if (!entry) return null
    this.past.push({ label: entry.label, snapshot: clone(current) })
    return entry.snapshot
  }

  clear(): void {
    this.past.length = 0
    this.future.length = 0
    this.pending = null
    this.pendingChanged = false
  }

  get depth(): number {
    return this.past.length
  }
}
