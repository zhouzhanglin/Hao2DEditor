import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HaoBridge, IpcResult, SpinePreviewInfo } from '@shared/ipcTypes'

const core = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
  convertFileSrc: vi.fn((path: string) => `asset://${path}`)
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: core.invoke,
  isTauri: core.isTauri,
  convertFileSrc: core.convertFileSrc
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => undefined)
}))

import { installTauriBridge } from '@editor/tauriBridge'
import { getPlatform } from '@editor/platform'

function bridge(): HaoBridge {
  return (globalThis as unknown as { window: { hao: HaoBridge } }).window.hao
}

describe('Tauri 桥接层', () => {
  beforeAll(() => {
    vi.stubGlobal('window', { hao: undefined })
    vi.stubGlobal('navigator', { platform: 'MacIntel', language: 'zh-CN' })
    installTauriBridge()
  })

  beforeEach(() => {
    core.invoke.mockReset()
    core.isTauri.mockReturnValue(true)
  })

  it('writeBinary 通过 raw invoke 发送字节，不走 base64 JSON', async () => {
    const bytes = new Uint8Array([1, 2, 3, 250])
    core.invoke.mockImplementation(async (cmd: string, args: unknown) => {
      if (cmd === 'begin_write_batch') {
        expect(args).toEqual({ manifest: [{ path: '/proj/a.bin', kind: 'binary' }] })
        return 'batch-1'
      }
      if (cmd === 'push_write_chunk') return undefined
      if (cmd === 'finish_write_batch') {
        expect(args).toEqual({ batchId: 'batch-1' })
        return [{ path: '/proj/a.bin', ok: true }]
      }
      throw new Error(`unexpected ${cmd}`)
    })
    const result = await bridge().writeBinary('/proj/a.bin', bytes)
    expect(result).toEqual({ ok: true, data: undefined })
    const pushCall = core.invoke.mock.calls.find((call) => call[0] === 'push_write_chunk')
    expect(pushCall?.[1]).toBe(bytes)
    expect(pushCall?.[2]).toEqual({ headers: { 'hao-batch': 'batch-1', 'hao-index': '0' } })
    const beginCall = core.invoke.mock.calls.find((call) => call[0] === 'begin_write_batch')
    expect(JSON.stringify(beginCall?.[1])).not.toContain('base64')
  })

  it('writeBatch 文本内联、二进制逐条 raw 推送并保留原索引', async () => {
    const binary = new Uint8Array([9, 8, 7])
    core.invoke.mockImplementation(async (cmd: string, args: unknown) => {
      if (cmd === 'begin_write_batch') {
        expect(args).toEqual({
          manifest: [
            { path: '/p/a.txt', kind: 'text', text: 'hi' },
            { path: '/p/b.png', kind: 'binary' },
            { path: '/p/c.bin', kind: 'binary', empty: true }
          ]
        })
        return 'batch-2'
      }
      if (cmd === 'push_write_chunk') return undefined
      if (cmd === 'finish_write_batch') {
        return [
          { path: '/p/a.txt', ok: true },
          { path: '/p/b.png', ok: true },
          { path: '/p/c.bin', ok: true }
        ]
      }
      throw new Error(`unexpected ${cmd}`)
    })
    const result = await bridge().writeBatch([
      { path: '/p/a.txt', text: 'hi' },
      { path: '/p/b.png', bytes: binary },
      { path: '/p/c.bin', bytes: new Uint8Array() }
    ])
    expect(result).toEqual({ ok: true, data: undefined })
    const pushes = core.invoke.mock.calls.filter((call) => call[0] === 'push_write_chunk')
    expect(pushes).toHaveLength(1)
    expect(pushes[0][1]).toBe(binary)
    expect(pushes[0][2]).toEqual({ headers: { 'hao-batch': 'batch-2', 'hao-index': '1' } })
  })

  it('writeBinary 失败返回具体文件错误，DesktopPlatform 抛出而不是吞掉', async () => {
    core.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'begin_write_batch') return 'batch-3'
      if (cmd === 'push_write_chunk') return undefined
      if (cmd === 'finish_write_batch') {
        return [{ path: '/p/x.png', ok: false, error: '磁盘只读' }]
      }
      throw new Error(`unexpected ${cmd}`)
    })
    const raw = await bridge().writeBinary('/p/x.png', new Uint8Array([1]))
    expect(raw.ok).toBe(false)
    expect(!raw.ok && raw.error).toContain('/p/x.png')
    expect(!raw.ok && raw.error).toContain('磁盘只读')
    core.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'begin_write_batch') return 'batch-4'
      if (cmd === 'push_write_chunk') return undefined
      if (cmd === 'finish_write_batch') {
        return [{ path: '/p/x.png', ok: false, error: '磁盘只读' }]
      }
      throw new Error(`unexpected ${cmd}`)
    })
    await expect(getPlatform().writeBinary('/p/x.png', new Uint8Array([1]))).rejects.toThrow('磁盘只读')
  })

  it('writeBatch 推送异常会清理批次并返回错误', async () => {
    core.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'begin_write_batch') return 'batch-5'
      if (cmd === 'push_write_chunk') throw new Error('IPC 断开')
      if (cmd === 'finish_write_batch') return [{ path: '/p/a.bin', ok: false, error: '缺少文件内容' }]
      throw new Error(`unexpected ${cmd}`)
    })
    const result = await bridge().writeBatch([{ path: '/p/a.bin', bytes: new Uint8Array([1]) }])
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain('IPC 断开')
    const finishCalls = core.invoke.mock.calls.filter((call) => call[0] === 'finish_write_batch')
    expect(finishCalls.length).toBeGreaterThan(0)
  })

  it('writeText 小文本保持 JSON，大文本走 raw UTF-8；readText 走 raw 并去 BOM', async () => {
    core.invoke.mockImplementation(async (cmd: string, args: unknown) => {
      if (cmd === 'desktop') {
        expect(args).toEqual({ method: 'writeText', args: ['/p/small.txt', 'small'] })
        return { ok: true, data: null }
      }
      if (cmd === 'begin_write_batch') {
        expect(args).toEqual({ manifest: [{ path: '/p/big.json', kind: 'text' }] })
        return 'batch-6'
      }
      if (cmd === 'push_write_chunk') {
        expect(new TextDecoder().decode(args as Uint8Array)).toBe('x'.repeat(70 * 1024))
        return undefined
      }
      if (cmd === 'finish_write_batch') return [{ path: '/p/big.json', ok: true }]
      throw new Error(`unexpected ${cmd}`)
    })
    const small = await bridge().writeText('/p/small.txt', 'small')
    expect(small).toEqual({ ok: true, data: null })
    const big = 'x'.repeat(70 * 1024)
    const large = await bridge().writeText('/p/big.json', big)
    expect(large).toEqual({ ok: true, data: undefined })
    const pushCall = core.invoke.mock.calls.find((call) => call[0] === 'push_write_chunk')
    expect(pushCall?.[1]).toBeInstanceOf(Uint8Array)

    core.invoke.mockReset()
    core.invoke.mockResolvedValueOnce(new TextEncoder().encode('\uFEFF{"a":1}').buffer)
    const text = await bridge().readText('/p/a.json')
    expect(text).toEqual({ ok: true, data: '{"a":1}' })
    expect(core.invoke).toHaveBeenCalledWith('read_file', { path: '/p/a.json' })
  })

  it('copyFiles 走原生命令并传播失败', async () => {
    core.invoke.mockResolvedValueOnce([{ from: '/a.png', to: '/proj/images/a.png', status: 'copied' }])
    const ok = await bridge().copyFiles([{ from: '/a.png', to: '/proj/images/a.png' }])
    expect(ok).toEqual({
      ok: true,
      data: [{ from: '/a.png', to: '/proj/images/a.png', status: 'copied' }]
    })
    expect(core.invoke).toHaveBeenCalledWith('copy_files', {
      files: [{ from: '/a.png', to: '/proj/images/a.png' }]
    })

    core.invoke.mockRejectedValueOnce(new Error('denied'))
    const denied = await bridge().copyFiles([{ from: '/a.png', to: '/proj/images/a.png' }])
    expect(denied.ok).toBe(false)
    expect(!denied.ok && denied.error).toContain('denied')

    core.invoke.mockRejectedValueOnce(new Error('denied'))
    await expect(getPlatform().copyFiles([{ from: '/a.png', to: '/proj/images/a.png' }])).rejects.toThrow('denied')
  })

  it('startSpinePreview 分步上传元数据与 raw 页字节', async () => {
    const pages = [
      { name: 'page0.png', bytes: new Uint8Array([1, 2]) },
      { name: 'page1.png', bytes: new Uint8Array([3]) }
    ]
    const session = {
      title: 'Demo',
      locale: 'zh-CN' as const,
      pages,
      skeletons: [
        {
          id: 's0',
          name: 'hero',
          json: '{}',
          atlas: 'hero.atlas',
          animations: [],
          skins: [],
          defaultAnimation: '',
          defaultSkin: ''
        }
      ]
    }
    const info: SpinePreviewInfo = { url: 'http://127.0.0.1:1/p/t/', lanUrls: [], token: 't' }
    let pushed = 0
    core.invoke.mockImplementation(async (cmd: string, args: unknown, options?: unknown) => {
      if (cmd === 'begin_preview') {
        expect(args).toEqual({
          session: {
            ...session,
            pages: [{ name: 'page0.png' }, { name: 'page1.png' }]
          }
        })
        return 'preview-1'
      }
      if (cmd === 'push_preview_page') {
        expect(args).toBe(pages[pushed].bytes)
        expect(options).toEqual({
          headers: { 'hao-preview': 'preview-1', 'hao-page': String(pushed) }
        })
        pushed++
        return undefined
      }
      if (cmd === 'finish_preview') {
        expect(args).toEqual({ sessionId: 'preview-1' })
        return info
      }
      throw new Error(`unexpected ${cmd}`)
    })
    const result = await bridge().startSpinePreview(session)
    expect(result).toEqual({ ok: true, data: info })
    expect(pushed).toBe(2)
  })

  it('startSpinePreview 上传失败时取消预览会话并返回错误', async () => {
    core.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'begin_preview') return 'preview-2'
      if (cmd === 'push_preview_page') throw new Error('页数据无效')
      if (cmd === 'cancel_preview') return undefined
      throw new Error(`unexpected ${cmd}`)
    })
    const result = await bridge().startSpinePreview({
      title: 'Demo',
      pages: [{ name: 'page0.png', bytes: new Uint8Array([1]) }],
      skeletons: [
        {
          id: 's0',
          name: 'hero',
          json: '{}',
          atlas: '',
          animations: [],
          skins: [],
          defaultAnimation: '',
          defaultSkin: ''
        }
      ]
    })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain('页数据无效')
    expect(core.invoke).toHaveBeenCalledWith('cancel_preview', { sessionId: 'preview-2' })
  })

  it('writeText/writeBatch 的失败也会由 DesktopPlatform 抛出', async () => {
    core.invoke.mockResolvedValueOnce({ ok: false, error: '拒绝写入' })
    await expect(getPlatform().writeText('/p/a.txt', 'x')).rejects.toThrow('拒绝写入')

    core.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'begin_write_batch') return 'batch-7'
      if (cmd === 'push_write_chunk') return undefined
      if (cmd === 'finish_write_batch') return [{ path: '/p/a.bin', ok: false, error: '空间不足' }]
      throw new Error(`unexpected ${cmd}`)
    })
    await expect(
      getPlatform().writeBatch([{ path: '/p/a.bin', bytes: new Uint8Array([1]) }])
    ).rejects.toThrow('空间不足')
  })

  it('pushVideoFrame 继续用 raw invoke + header', async () => {
    const frame = new Uint8Array(4)
    core.invoke.mockResolvedValueOnce(undefined)
    const result = await bridge().pushVideoFrame('vid-1', frame)
    expect(result).toEqual({ ok: true, data: undefined } satisfies IpcResult<void>)
    expect(core.invoke).toHaveBeenCalledWith('push_frame', frame, {
      headers: { 'hao-session': 'vid-1' }
    })
  })
})
