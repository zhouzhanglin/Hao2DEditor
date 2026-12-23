import { bakeSkeletonVat } from '@core/codec/vatBaker'
import { encodeRawRgbaPng } from '@core/codec/rawPng'
import { t } from '@i18n'
import { dirName, getPlatform, joinPath } from '../platform'
import { useProjectStore } from '../store/projectStore'
import { encodeAtlasPages, loadImageBitmap } from './pngEncoder'
import { listFiles, prepareWritePages, readPageBytes, uniqueWarnings } from './exportService'
import type { ExportResult, RuntimeExportPlan } from './exportService'

export interface BakedVatWriteOptions {
  /** 烘焙采样帧率（默认取骨架帧率，通常 30fps） */
  sampleFps?: number
}

/**
 * 导出烘焙动画（GPU Instancing / VAT）：
 * 将所有选中骨架的动画逐帧烘焙为 RGBA8 16-bit 归一化顶点位置贴图（及按需的颜色贴图），
 * 连同静态网格 / 剪辑元数据 JSON 与角色图集一起写进 `<dir>/<stem>/`。
 */
export async function writeBakedVatExport(
  dir: string,
  plan: RuntimeExportPlan,
  options: BakedVatWriteOptions = {}
): Promise<ExportResult> {
  const platform = getPlatform()
  const doc = useProjectStore.getState().document
  const warnings: string[] = [...plan.warnings]
  const outDir = joinPath(dir, plan.stem)

  for (const image of doc.images) {
    const imageDir = dirName(image.path)
    if (imageDir) await platform.registerAssetRoot(imageDir)
  }

  const bitmaps = new Map<string, ImageBitmap | null>()
  const pngs = await encodeAtlasPages(
    plan.pageSources.map((source) => (source.kind === 'packed' ? source.plan : null)),
    async (name) => {
      if (bitmaps.has(name)) return bitmaps.get(name) ?? null
      const image = doc.images.find((entry) => entry.name === name)
      const bitmap = image ? await loadImageBitmap(await platform.imageUrl(image.path)) : null
      bitmaps.set(name, bitmap)
      return bitmap
    }
  )

  const pageBytes = await prepareWritePages(plan, pngs, outDir)
  if (pageBytes.failed.length > 0) {
    warnings.push(t('图集页 {0} 读不出内容（源图缺失或无法读取）', pageBytes.failed.join(' / ')))
  }

  const files: Array<{ path: string; text?: string; bytes?: Uint8Array }> = []
  const exportedNames: string[] = []

  // 图集页
  plan.pageFiles.forEach((file, index) => {
    const bytes = pageBytes.bytes[index]
    if (bytes && bytes.length > 0) {
      files.push({ path: joinPath(outDir, file), bytes })
      exportedNames.push(file)
    }
  })

  // 逐骨架烘焙 VAT
  let totalBakedFrames = 0
  for (const entry of plan.skeletons) {
    const base = entry.stem
    const posTexName = `${base}_vat_pos.png`
    const colorTexName = `${base}_vat_color.png`
    const jsonName = `${base}.vat.json`

    const baked = bakeSkeletonVat(entry.asset, {
      sampleFps: options.sampleFps,
      positionTextureName: posTexName,
      colorTextureName: colorTexName
    })
    for (const w of baked.warnings) warnings.push(`${entry.name}: ${w}`)

    files.push({
      path: joinPath(outDir, jsonName),
      text: `${JSON.stringify(baked.metadata, null, 2)}\n`
    })
    exportedNames.push(jsonName)

    if (baked.metadata.vertexCount > 0 && baked.metadata.totalFrames > 0) {
      totalBakedFrames += baked.metadata.totalFrames
      const posPng = await encodeRawRgbaPng(
        baked.metadata.vertexCount,
        baked.metadata.totalFrames,
        baked.positionPixels
      )
      files.push({ path: joinPath(outDir, posTexName), bytes: posPng })
      exportedNames.push(posTexName)

      if (baked.colorPixels) {
        const colorPng = await encodeRawRgbaPng(
          baked.metadata.vertexCount,
          baked.metadata.totalFrames,
          baked.colorPixels
        )
        files.push({ path: joinPath(outDir, colorTexName), bytes: colorPng })
        exportedNames.push(colorTexName)
      }
    }
  }

  await platform.writeBatch(files)
  const finalWarnings = uniqueWarnings(warnings)
  useProjectStore.getState().setWarnings(finalWarnings)

  const summary =
    plan.skeletons.length > 1
      ? t('已导出烘焙动画到 {0}/（{1} 个骨架 · {2} 帧 · {3}）', [
          plan.stem,
          plan.skeletons.length,
          totalBakedFrames,
          listFiles(exportedNames)
        ])
      : t('已导出烘焙动画到 {0}/（{1} 帧 · {2}）', [
          plan.stem,
          totalBakedFrames,
          listFiles(exportedNames)
        ])

  return {
    ok: true,
    message:
      finalWarnings.length > 0 ? t('{0}（有 {1} 条提示）', [summary, finalWarnings.length]) : summary,
    warnings: finalWarnings,
    files: exportedNames
  }
}

export interface VatPreviewBundle {
  pages: Array<{ name: string; bytes: Uint8Array }>
  skeletons: Array<{
    id: string
    name: string
    json: string
    atlas: string
    animations: string[]
    skins: string[]
    defaultAnimation: string
    defaultSkin: string
  }>
  warnings: string[]
}

/**
 * 构建 GPU Instancing（VAT）在线预览包：
 * 把所有骨架烘焙为 `*.vat.json` + `*_vat_pos.png`（及按需 `*_vat_color.png`），
 * 与角色图集页一起打进 `pages`，交给主进程 preview 服务直接用 `Hao2dThreeRuntime.createVatInstanced` 预览。
 */
export async function buildVatPreviewBundles(
  plan: RuntimeExportPlan,
  options: BakedVatWriteOptions = {}
): Promise<VatPreviewBundle> {
  const platform = getPlatform()
  const doc = useProjectStore.getState().document
  const warnings: string[] = [...plan.warnings]

  for (const image of doc.images) {
    const imageDir = dirName(image.path)
    if (imageDir) await platform.registerAssetRoot(imageDir)
  }

  const bitmaps = new Map<string, ImageBitmap | null>()
  const pngs = await encodeAtlasPages(
    plan.pageSources.map((source) => (source.kind === 'packed' ? source.plan : null)),
    async (name) => {
      if (bitmaps.has(name)) return bitmaps.get(name) ?? null
      const image = doc.images.find((entry) => entry.name === name)
      const bitmap = image ? await loadImageBitmap(await platform.imageUrl(image.path)) : null
      bitmaps.set(name, bitmap)
      return bitmap
    }
  )

  const pageBytes = await readPageBytes(plan, pngs)
  if (pageBytes.failed.length > 0) {
    warnings.push(t('图集页 {0} 读不出内容（源图缺失或无法读取）', pageBytes.failed.join(' / ')))
  }

  const pages: Array<{ name: string; bytes: Uint8Array }> = []
  plan.pageFiles.forEach((name, index) => {
    const bytes = pageBytes.bytes[index]
    if (bytes && bytes.length > 0) pages.push({ name, bytes })
  })

  const skeletons: VatPreviewBundle['skeletons'] = []
  for (let index = 0; index < plan.skeletons.length; index++) {
    const entry = plan.skeletons[index]
    const id = `s${index}`
    const posTexName = `${id}_vat_pos.png`
    const colorTexName = `${id}_vat_color.png`
    const baked = bakeSkeletonVat(entry.asset, {
      sampleFps: options.sampleFps,
      positionTextureName: posTexName,
      colorTextureName: colorTexName
    })
    for (const w of baked.warnings) warnings.push(`${entry.name}: ${w}`)

    if (baked.metadata.vertexCount > 0 && baked.metadata.totalFrames > 0) {
      pages.push({
        name: posTexName,
        bytes: await encodeRawRgbaPng(
          baked.metadata.vertexCount,
          baked.metadata.totalFrames,
          baked.positionPixels
        )
      })
      if (baked.colorPixels) {
        pages.push({
          name: colorTexName,
          bytes: await encodeRawRgbaPng(
            baked.metadata.vertexCount,
            baked.metadata.totalFrames,
            baked.colorPixels
          )
        })
      }
    }

    skeletons.push({
      id,
      name: entry.name,
      json: JSON.stringify(baked.metadata),
      atlas: '',
      animations: baked.metadata.clips.map((c) => c.name),
      skins: entry.asset.skins.map((s) => s.name),
      defaultAnimation: baked.metadata.clips[0]?.name ?? '',
      defaultSkin: baked.metadata.skin
    })
  }

  return { pages, skeletons, warnings: uniqueWarnings(warnings) }
}
