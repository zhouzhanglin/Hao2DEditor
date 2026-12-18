import { execFileSync } from 'node:child_process'
import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const target = new URL('engine/target/', root)
execFileSync('cargo', [
  'build', '--locked', '--manifest-path', 'engine/Cargo.toml',
  '--target', 'wasm32-unknown-unknown', '--release',
  '--target-dir', fileURLToPath(target)
], { cwd: fileURLToPath(root), stdio: 'inherit' })
const generated = new URL('src/generated/', root)
await mkdir(generated, { recursive: true })
await copyFile(
  new URL('wasm32-unknown-unknown/release/hao2d_engine.wasm', target),
  new URL('hao2d_engine.wasm', generated)
)
