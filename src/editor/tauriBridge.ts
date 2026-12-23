import { convertFileSrc, invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type {
  BatchFile,
  CopyFileRequest,
  CopyFileResult,
  HaoBridge,
  IpcResult,
  SpinePreviewInfo,
  SpinePreviewSession
} from '@shared/ipcTypes'
import { buildMenuTemplate } from '../main/menuTemplate'
import { labelsFor, normalizeLocale } from '../main/menuLabels'

/** 大文本（工程 JSON 等）走 raw UTF-8，避免 JSON 转义 + 字符串放大；小文本保持旧 JSON 通道 */
const RAW_TEXT_THRESHOLD = 64 * 1024

function call<T>(method: string, ...args: unknown[]): Promise<IpcResult<T>> {
  return invoke<IpcResult<T>>('desktop', { method, args }).catch((error: unknown) => ({
    ok: false,
    error: String(error)
  }))
}

function on<T>(event: string, cb: (payload: T) => void): () => void {
  let disposed = false
  const registration = listen<T>(event, ({ payload }) => {
    if (!disposed) cb(payload)
  })
  void registration.catch(console.error)
  return () => {
    disposed = true
    void registration.then((unlisten) => unlisten(), () => undefined)
  }
}

interface WriteManifestItem {
  path: string
  kind: 'text' | 'binary'
  text?: string
  empty?: boolean
}

interface WriteResult {
  path: string
  ok: boolean
  error?: string
}

/**
 * raw 写批次：begin 只传路径/类型清单，大文件内容通过 raw body + header 逐条发送，
 * 不再有 base64 / JSON 编码放大；finish 汇总每个文件的结果并转成具体错误。
 */
async function runWriteBatch(
  manifest: WriteManifestItem[],
  payloads: Array<{ index: number; bytes: Uint8Array }>
): Promise<IpcResult<void>> {
  let batchId: string
  try {
    batchId = await invoke<string>('begin_write_batch', { manifest })
  } catch (error) {
    return { ok: false, error: String(error) }
  }
  try {
    for (const payload of payloads) {
      await invoke('push_write_chunk', payload.bytes, {
        headers: { 'hao-batch': batchId, 'hao-index': String(payload.index) }
      })
    }
    const results = await invoke<WriteResult[]>('finish_write_batch', { batchId })
    const failed = results.find((item) => !item.ok)
    if (failed) {
      return { ok: false, error: `写入 ${failed.path} 失败：${failed.error ?? '未知错误'}` }
    }
    return { ok: true, data: undefined }
  } catch (error) {
    await invoke('finish_write_batch', { batchId }).catch(() => undefined)
    return { ok: false, error: String(error) }
  }
}

/** 单/批文件写入：文本内联在 manifest（小文本），二进制/大文本走 raw body */
function writeBatchRaw(files: BatchFile[]): Promise<IpcResult<void>> {
  const manifest: WriteManifestItem[] = []
  const payloads: Array<{ index: number; bytes: Uint8Array }> = []
  files.forEach((file, index) => {
    if (typeof file.text === 'string') {
      manifest.push({ path: file.path, kind: 'text', text: file.text })
      return
    }
    const bytes = file.bytes
    if (!bytes || bytes.length === 0) {
      manifest.push({ path: file.path, kind: 'binary', empty: true })
      return
    }
    manifest.push({ path: file.path, kind: 'binary' })
    payloads.push({ index, bytes })
  })
  return runWriteBatch(manifest, payloads)
}

function writeBinaryRaw(path: string, bytes: Uint8Array): Promise<IpcResult<void>> {
  if (bytes.length === 0) {
    return runWriteBatch([{ path, kind: 'binary', empty: true }], [])
  }
  return runWriteBatch([{ path, kind: 'binary' }], [{ index: 0, bytes }])
}

function writeTextRaw(path: string, text: string): Promise<IpcResult<void>> {
  const bytes = new TextEncoder().encode(text)
  return runWriteBatch([{ path, kind: 'text' }], [{ index: 0, bytes }])
}

function readTextRaw(path: string): Promise<IpcResult<string>> {
  return invoke<ArrayBuffer>('read_file', { path }).then(
    (buffer) => {
      const text = new TextDecoder().decode(new Uint8Array(buffer))
      return { ok: true, data: text.startsWith('\uFEFF') ? text.slice(1) : text }
    },
    (error: unknown) => ({ ok: false, error: String(error) })
  )
}

function copyFiles(files: CopyFileRequest[]): Promise<IpcResult<CopyFileResult[]>> {
  return invoke<CopyFileResult[]>('copy_files', { files }).then(
    (results) => ({ ok: true, data: results }),
    (error: unknown) => ({ ok: false, error: String(error) })
  )
}

export function installTauriBridge(): void {
  if (!isTauri()) return
  const platform = /Mac/.test(navigator.platform) ? 'darwin' : /Win/.test(navigator.platform) ? 'win32' : 'linux'
  const startPreview: HaoBridge['startSpinePreview'] = async (session) => {
    const metadata = { ...session, pages: session.pages.map((page) => ({ name: page.name })) }
    let sessionId: string
    try {
      sessionId = await invoke<string>('begin_preview', { session: metadata })
    } catch (error) {
      return { ok: false, error: String(error) }
    }
    try {
      for (let index = 0; index < session.pages.length; index++) {
        await invoke('push_preview_page', session.pages[index].bytes, {
          headers: { 'hao-preview': sessionId, 'hao-page': String(index) }
        })
      }
      const info = await invoke<SpinePreviewInfo>('finish_preview', { sessionId })
      return { ok: true, data: info }
    } catch (error) {
      await invoke('cancel_preview', { sessionId }).catch(() => undefined)
      return { ok: false, error: String(error) }
    }
  }
  const startNativePreview: HaoBridge['startNativePreview'] = async (session) => {
    const metadata = { ...session, pages: session.pages.map((page) => ({ name: page.name })) }
    let sessionId: string
    try {
      sessionId = await invoke<string>('begin_preview', { session: metadata })
    } catch (error) {
      return { ok: false, error: String(error) }
    }
    try {
      for (let index = 0; index < session.pages.length; index++) {
        await invoke('push_preview_page', session.pages[index].bytes, {
          headers: { 'hao-preview': sessionId, 'hao-page': String(index) }
        })
      }
      await invoke('finish_native_preview', { sessionId })
      return { ok: true, data: undefined }
    } catch (error) {
      await invoke('cancel_preview', { sessionId }).catch(() => undefined)
      return { ok: false, error: String(error) }
    }
  }
  window.hao = {
    isDesktop: true,
    platform,
    getPathForFile: () => '',
    openDialog: (options) => call('openDialog', options),
    saveDialog: (options) => call('saveDialog', options),
    readText: (path) => readTextRaw(path),
    readBinary: async (path) => {
      try {
        const bytes = await invoke<ArrayBuffer>('read_file', { path })
        return { ok: true, data: new Uint8Array(bytes) }
      } catch (error) {
        return { ok: false, error: String(error) }
      }
    },
    writeText: (path, text) => (text.length > RAW_TEXT_THRESHOLD ? writeTextRaw(path, text) : call('writeText', path, text)),
    writeBinary: (path, bytes) => writeBinaryRaw(path, bytes),
    writeBatch: (files) => writeBatchRaw(files),
    copyFiles: (files) => copyFiles(files),
    listDir: (dir, recursive) => call('listDir', dir, recursive),
    exists: (path) => call('exists', path),
    deleteFile: (path) => call('deleteFile', path),
    imageInfo: (paths) => call('imageInfo', paths),
    registerAssetRoot: (dir) => call('registerAssetRoot', dir),
    watchAssetsDir: (dir) => call('watchAssetsDir', dir),
    onAssetsChanged: (cb) => on('hao-assets-changed', cb),
    recentList: () => call('recentList'),
    recentAdd: (path) => call('recentAdd', path),
    recentRemove: (path) => call('recentRemove', path),
    revealInFolder: (path) => call('revealInFolder', path),
    setTitle: (title) => call('setTitle', title),
    fileUrl: (path, revision) => {
      const url = convertFileSrc(path)
      return revision ? `${url}?v=${revision}` : url
    },
    startSpinePreview: startPreview,
    startHao2dPreview: startPreview as HaoBridge['startHao2dPreview'],
    startNativePreview,
    stopNativePreview: () => call('stopNativePreview'),
    startThreejsPreview: startPreview as HaoBridge['startThreejsPreview'],
    stopSpinePreview: () => call('stopPreview'),
    stopHao2dPreview: () => call('stopPreview'),
    stopThreejsPreview: () => call('stopPreview'),
    openExternal: (url) => call('openExternal', url),
    systemLocale: () => call('systemLocale'),
    setAppLocale: (locale) => call('setMenu', buildMenuTemplate({
      appName: 'Hao2D Editor',
      isMac: platform === 'darwin',
      labels: labelsFor(normalizeLocale(locale)),
      dispatch: () => undefined
    })),
    startVideoExport: (options) => call('startVideoExport', options),
    pushVideoFrame: async (sessionId, frame) => {
      try {
        await invoke('push_frame', frame, { headers: { 'hao-session': sessionId } })
        return { ok: true, data: undefined }
      } catch (error) {
        return { ok: false, error: String(error) }
      }
    },
    finishVideoExport: (sessionId) => call('finishVideoExport', sessionId),
    cancelVideoExport: (sessionId) => call('cancelVideoExport', sessionId),
    openRuntimesDir: () => call('openRuntimesDir'),
    aiMcpInfo: () => call('aiMcpInfo'),
    aiInstallMcp: () => call('aiInstallMcp'),
    aiSkillsInfo: () => call('aiSkillsInfo'),
    aiSharedDocs: () => call('aiSharedDocs'),
    aiOpenSkillsDir: () => call('aiOpenSkillsDir'),
    aiInstallSkill: (options) => call('aiInstallSkill', options),
    onMenuCommand: (cb) => on('hao-menu-command', cb),
    onOpenProjectRequest: (cb) => on('hao-open-project', cb),
    consumeOpenRequests: () => call('consumeOpenRequests'),
    onCommandRequest: (cb) => on('hao-command-request', cb),
    sendCommandResult: (response) => { void call('sendCommandResult', response) }
  }
}
