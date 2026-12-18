import { createRequire } from 'node:module'
import { access, copyFile, mkdir, chmod } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
let binary
try {
  binary = require('ffmpeg-static')
  if (binary) await access(binary)
} catch {
  binary = undefined
}
if (binary) {
  const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
  const target = fileURLToPath(new URL(`../resources/ffmpeg/${platform}/`, import.meta.url))
  const executable = join(target, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  await mkdir(target, { recursive: true })
  await copyFile(binary, executable)
  if (process.platform !== 'win32') await chmod(executable, 0o755)
  for (const name of ['ffmpeg.LICENSE', 'ffmpeg.README']) {
    const file = join(dirname(binary), name)
    await copyFile(file, join(target, name)).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
}
