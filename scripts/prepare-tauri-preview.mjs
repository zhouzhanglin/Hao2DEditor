import { copyFile } from 'node:fs/promises'
await copyFile(
  new URL('../node_modules/@esotericsoftware/spine-core/dist/iife/spine-core.min.js', import.meta.url),
  new URL('../src-tauri/spine-core.min.js', import.meta.url)
)
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { transform } from 'esbuild'

const source = new URL('../src/main/preview/', import.meta.url)
const target = new URL('../src-tauri/preview-en/', import.meta.url)
const typescript = await readFile(new URL('previewI18n.ts', source), 'utf8')
const { code } = await transform(typescript, { loader: 'ts', format: 'esm' })
const { localizePreview } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
await mkdir(target, { recursive: true })
for (const name of ['page.html', 'page-hao2d.html', 'page-threejs.html', 'page-vat.html', 'app.js', 'hao2dApp.js', 'threejsApp.js', 'vatApp.js']) {
  await writeFile(new URL(name, target), localizePreview(await readFile(new URL(name, source), 'utf8'), 'en'))
}
