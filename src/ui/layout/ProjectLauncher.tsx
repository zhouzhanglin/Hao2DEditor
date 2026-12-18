import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, ExternalLink, FilePlus2, FolderOpen, History, Package, Trash2 } from 'lucide-react'
import packageInfo from '../../../package.json'
import { getPlatform } from '@editor/platform'
import { recentProjects } from '@editor/services/projectIo'
import ContextMenu from '@ui/widgets/ContextMenu'
import { t } from '@i18n'

export interface ProjectLauncherProps {
  onNew: () => void
  onOpen: () => void
  onOpenRecent: (path: string) => void
}

/** 与主界面 MenuBar 同一张图标；baseURI 让 dev(http) 和打包后(file://) 都能取到。 */
const APP_ICON = new URL('app-icon.png', document.baseURI).href
const APP_VERSION = packageInfo.version
const APP_AUTHOR = packageInfo.author

/** 列表里优先显示工程文件名，完整路径放到第二行，避免一整行路径把布局撑歪。 */
function projectName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed
  return base.replace(/\.hao2dproj$/i, '') || base
}

/**
 * 软件启动后的全屏工程入口：最近工程列表居中，新建 / 打开放在列表上方。
 *
 * 用 portal 挂在 body 上，层级低于弹窗（z-900），这样点「新建项目」时弹窗能正常盖在上面；
 * 工程一旦打开（含双击 .hao2dproj 启动），App 会卸载它，编辑器照常工作。
 */
export default function ProjectLauncher({ onNew, onOpen, onOpenRecent }: ProjectLauncherProps) {
  const [list, setList] = useState<string[]>([])
  const [runtimeError, setRuntimeError] = useState('')
  const [manageMode, setManageMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [deleting, setDeleting] = useState(false)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; path: string } | null>(null)
  // 与主界面一致：macOS 隐藏标题栏后要留出交通灯的位置，其它平台不用。
  const leftInset = getPlatform().platform === 'darwin' ? 'pl-[86px]' : 'pl-2'

  useEffect(() => {
    let alive = true
    void recentProjects().then((items) => {
      if (alive) setList(items)
    })
    return () => {
      alive = false
    }
  }, [])

  const toggleManage = () => {
    setManageMode((value) => !value)
    setSelected(new Set())
  }

  const toggleSelected = (path: string) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const deleteSelected = async () => {
    if (selected.size === 0 || deleting) return
    const paths = list.filter((path) => selected.has(path))
    setDeleting(true)
    try {
      // 逐条写：主进程最近列表是单个 JSON 文件，并发写会互相覆盖。
      for (const path of paths) await getPlatform().recentRemove(path)
      setList((previous) => previous.filter((path) => !selected.has(path)))
      setSelected(new Set())
    } finally {
      setDeleting(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[800] flex flex-col bg-ink-900 text-content-hi"
      role="dialog"
      aria-label={t('最近打开的工程')}
    >
      <header
        data-tauri-drag-region="deep"
        className={`hao-window-drag flex h-[30px] shrink-0 items-center gap-2 border-b border-line bg-ink-800 ${leftInset} pr-2`}
      >
        <div className="flex select-none items-center gap-1.5">
          <img src={APP_ICON} alt="" width={18} height={18} draggable={false} className="shrink-0" />
          <span className="text-panel font-semibold tracking-wide text-content-hi">Hao2D</span>
          <span className="text-3xs text-content-lo">Editor</span>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[860px] flex-col justify-start px-8 pb-10 pt-12">
          <div className="mb-4 flex w-full items-center justify-between gap-6 rounded-[8px] border border-line bg-gradient-to-r from-ink-800 via-ink-800/80 to-ink-800/40 px-4 py-4">
            <div className="flex min-w-0 items-center gap-4">
              <img src={APP_ICON} alt="" width={44} height={44} draggable={false} className="shrink-0 rounded-[10px]" />
              <div className="min-w-0">
                <div className="truncate text-lg font-semibold tracking-wide text-content-hi">Hao2D Editor</div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-3xs text-content-lo">
                  <span>{t('版本')} v{APP_VERSION}</span>
                  <span>{t('作者')} {APP_AUTHOR}</span>
                </div>
                {runtimeError ? <div className="mt-1 text-3xs text-danger">{runtimeError}</div> : null}
              </div>
            </div>
            <button
              type="button"
              className="hao-btn h-8 shrink-0 gap-2 px-3"
              title={t('运行库')}
              onClick={() => {
                setRuntimeError('')
                void getPlatform().openRuntimesDir().then((result) => {
                  if (!result.ok) setRuntimeError(result.error)
                })
              }}
            >
              <Package size={14} />
              {t('运行库')}
            </button>
          </div>

          <div className="mb-3 flex items-center justify-start gap-2">
            <button type="button" className="hao-btn hao-btn-accent h-8 gap-2 px-4" onClick={onNew}>
              <FilePlus2 size={14} />
              {t('新建项目')}
            </button>
            <button type="button" className="hao-btn h-8 gap-2 px-4" onClick={onOpen}>
              <FolderOpen size={14} />
              {t('打开')}
            </button>
          </div>

          <section className="w-full overflow-hidden rounded-[8px] border border-line bg-ink-800/60 shadow-2xl shadow-black/20">
            <header className="flex items-center gap-2 border-b border-line bg-ink-800 px-4 py-2.5">
              <History size={14} className="shrink-0 text-content-lo" />
              <h1 className="text-xs font-medium text-content-mid">{t('最近打开的工程')}</h1>
              <span className="ml-auto text-3xs text-content-lo/70">{list.length}</span>
              <button
                type="button"
                aria-pressed={manageMode}
                className={['hao-btn h-6 px-2 text-3xs', manageMode ? 'hao-btn-accent' : ''].join(' ')}
                onClick={toggleManage}
              >
                {t('管理')}
              </button>
            </header>

            {list.length === 0 ? (
              <div className="px-4 py-12 text-center text-3xs text-content-lo">
                {t('还没有最近打开的工程')}
              </div>
            ) : (
              <ul className="max-h-[52vh] divide-y divide-line/70 overflow-y-auto">
                {list.map((path) => (
                  <li key={path}>
                    <div
                      role={manageMode ? undefined : 'button'}
                      tabIndex={manageMode ? -1 : 0}
                      className="group flex w-full cursor-pointer select-none items-center gap-3 px-4 py-3 text-left hover:bg-ink-700/60"
                      title={path}
                      onClick={() => {
                        if (manageMode) toggleSelected(path)
                        else onOpenRecent(path)
                      }}
                      onKeyDown={(event) => {
                        if (manageMode) return
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          onOpenRecent(path)
                        }
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        setContextMenu({ x: event.clientX, y: event.clientY, path })
                      }}
                    >
                      {manageMode ? (
                        <input
                          type="checkbox"
                          checked={selected.has(path)}
                          onClick={(event) => event.stopPropagation()}
                          onChange={() => toggleSelected(path)}
                          className="h-3.5 w-3.5 shrink-0 accent-accent"
                          aria-label={path}
                        />
                      ) : null}
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[6px] border border-line bg-ink-800 text-content-lo group-hover:border-accent/50 group-hover:text-accent">
                        <FolderOpen size={16} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium text-content-hi">
                          {projectName(path)}
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-3xs text-content-lo" title={path}>
                          {path}
                        </span>
                      </span>
                      {manageMode ? null : (
                        <ChevronRight
                          size={14}
                          className="shrink-0 text-content-lo/50 group-hover:text-content-mid"
                        />
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {manageMode && list.length > 0 ? (
              <div className="flex items-center justify-end border-t border-line bg-ink-800/60 px-4 py-2">
                <button
                  type="button"
                  className="hao-btn h-7 gap-1.5 px-3 text-danger disabled:cursor-not-allowed disabled:opacity-40"
                  disabled={selected.size === 0 || deleting}
                  onClick={() => void deleteSelected()}
                >
                  <Trash2 size={13} />
                  {t('删除')}
                </button>
              </div>
            ) : null}
          </section>
        </div>
      </div>

      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          title={projectName(contextMenu.path)}
          items={[
            {
              key: 'open',
              label: t('打开'),
              icon: <FolderOpen size={12} />,
              onSelect: () => onOpenRecent(contextMenu.path)
            },
            {
              key: 'folder',
              label: t('前往文件夹'),
              icon: <ExternalLink size={12} />,
              onSelect: () => {
                void getPlatform().revealInFolder(contextMenu.path)
              }
            },
            {
              key: 'delete',
              label: t('删除'),
              icon: <Trash2 size={12} />,
              danger: true,
              onSelect: () => {
                void getPlatform().recentRemove(contextMenu.path).then(() => {
                  setList((previous) => previous.filter((path) => path !== contextMenu.path))
                  setSelected((previous) => {
                    const next = new Set(previous)
                    next.delete(contextMenu.path)
                    return next
                  })
                })
              }
            }
          ]}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
    </div>,
    document.body
  )
}
